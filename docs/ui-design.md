# Jbovlacku UI design

This document alone defines the target visual system and twelve screen layouts.
An implementation needs no access to the optional design canvas to follow these requirements.
The [frontend specification](frontend.md) defines behavior, storage, accessibility, and acceptance scenarios.
The [format specification](format.md) defines field shapes, signatures, authority, and ranking.
The [implemented scope](implemented-scope.md) describes what the prototype does today. These layouts do not establish that a feature exists.

## Design principles

Search appears on every page. The initial page shows dictionary results rather than an introduction.
Result rows combine headword, rafsi, type, definition, attribution, date, and score.
An unlocked contributor can endorse or oppose from a result row in one action.
Creation starts with meaning and introduces structure through five steps.
Explanations appear beside the action that needs them. Critical state and errors remain visible.
The app has no general activity feed, chat, discussion controls, background images, gradients, or emoji.
An identity can have its own recent activity list.

## Shared shell and dimensions

The header and footer use a centered container with a maximum width of 64rem and 20px horizontal padding.
The header uses 10px vertical padding, an 8px row gap, and a 16px column gap.
It includes the wordmark, search, “Add a word,” the conditional “Not delivered” marker, and the local identity link.
The search field has a persistent accessible label, a search icon, and an accessible clear button.
With an existing key, the identity link includes a lock icon and an accessible description of its lock state.
Without a key, “Your key” opens `/identity` for creation or import. Navigation alone never generates a key.
The delivery marker counts distinct waiting and stopped records listed on Not delivered, not requests, retries, or peers.
Waiting records include offline failure, refusal, and unknown delivery. Stopped records stay in the list and count.
Normal transient sends and accepted index lag remain excluded.
Its details show independent outcomes for each peer. An ordinary transient send does not display it.

The footer includes the active view link, Recent, Settings, About, and Source on every page.
Recent opens `/recent`.
Settings opens `/preferences`. Its groups are Languages, Assistance, Search, Delivery, Storage, Export, Appearance and Optional services. Appearance includes ‘Show my judgments first on word pages’. Assistance has one checkbox, “Use AI assistance”. When it is off, every AI tagged button and suggestion panel disappears without leaving a gap.
For a personal view, its label reads “Trust: personal view.” The label follows the actual selected mode.
The footer uses 13px text, 14px vertical padding, and gaps of 6px by 18px.
Editor action bars supplement this navigation. They do not remove it.

| Surface | Maximum width | Main padding |
| --- | --- | --- |
| Search | 40rem | 18px top, 20px sides, 56px bottom |
| Word | 44rem | 36px top, 20px sides, 64px bottom |
| Local identity, public identity, trust | 40rem | 36px top, 20px sides, 64px bottom |
| Not delivered | 44rem | 36px top, 20px sides, 64px bottom |
| Wizard | 64rem | 32px top and sides of 20px |
| Publish step | 64rem | 32px top, 20px sides, 48px bottom |

Widths include the horizontal padding. The main content fills available space up to its maximum width.
The page uses neutral background, a surface header, and thin separators.
Content determines page height. A short page keeps the footer below its content.

## Fonts and type scale

The ordinary stack is `"Noto Sans", "STIX Two Math", Crisa, Verdana, sans-serif`.
Dedicated mathematical symbols put STIX Two Math first. Zbalermorna puts Crisa first and retains accessible Latin text.
An orthography choice changes display only. Copy controls offer an explicit format choice.
The gismu source table includes Noto Sans Devanagari, Noto Sans Arabic, and Noto Sans SC.
Self-host the required fonts, script subsets, and symbols. Retain their notices under the [dependency guide](dependencies.md).

| Use | Size | Weight | Other values |
| --- | --- | --- | --- |
| Body | 16px | 400 | Line height 1.5 |
| Result headword | 21px | 640 | Letter spacing -0.01em |
| Result definition | 17px | 400 | Line height 1.55 |
| Word headword and selected builder form | 44px | 680 | Line height 1.1, letter spacing -0.025em |
| Word definition | 21px | 400 | Same layout for all alternatives |
| Editor heading | 28px | 660 | Line height 1.2, letter spacing -0.015em |
| Metadata and field labels | 13px | 400 | Secondary or tertiary text |
| Header search | 18px | 400 | Minimum height 48px |
| Step label | 14px | 500 | Current step weight 650 |
| Step number | 12px | 650 | 24px circle |
| AI tag | 11px | 700 | Letter spacing 0.06em |

Lower-ranked definitions use secondary text without a smaller or incomplete block.
Scores and place numbers use tabular figures. Names use `<bdi>` to isolate their writing direction.
List dates use a month and year, such as “Sep 2024.” Identity activity can use “Oct 10.”
Signed event headers contain no creation timestamp. Show an import or source date only when its provenance supplies one.
Label a receipt date “Seen …” and identify the receiving server in its details.
A receipt date never implies the original creation date.
Omit unknown dates rather than assigning the current date.
Identity activity can use receipt chronology for navigation only. Dates never settle causal event order or conflicts.

## Color tokens

The theme follows the system preference. Settings can provide an explicit appearance preference.
These tokens define the starting palette. Implementations must meet the frontend's WCAG 2.2 AA release target.
Decorative separators do not establish sufficient contrast for interactive boundaries or selected states.

| Token | Light | Dark | Use |
| --- | --- | --- | --- |
| `bg` | `#f7f7f4` | `#121315` | Page background |
| `surface` | `#ffffff` | `#1a1c1f` | Header, fields, cards |
| `sunk` | `#eeeeea` | `#222429` | Place strips, quiet hover |
| `line` | `#e3e3dd` | `#2c2f34` | Decorative separators |
| `line2` | `#c9c9c1` | `#3d4147` | Secondary decorative borders |
| `ink` | `#1a1c1e` | `#ecebe6` | Main text |
| `ink2` | `#474c52` | `#c0c2c5` | Secondary text |
| `ink3` | `#656b72` | `#9da1a7` | Metadata |
| `accent` | `#0e6a5b` | `#5ec4ab` | Links, selected state |
| `accent-hover` | `#0a5549` | `#7fd3be` | Active hover |
| `on-accent` | `#ffffff` | `#06201a` | Text on primary buttons |
| `accent-soft` | `#e2efea` | `#16352e` | Selected backgrounds, AI tag |
| `mark` | `#d6ece4` | `#1f4a40` | Search matches |
| `warn` | `#7a4a00` | `#f0c47e` | Warning text |
| `warn-soft` | `#fbf0d9` | `#33270f` | Warning backgrounds |
| `warn-line` | `#e9cf9b` | `#5b4520` | Warning border |
| `focus` | `#2b63d9` | `#8db0ff` | Keyboard focus |

Amber appears on warnings and conflicts. State never depends on color alone.
Focus uses a 3px outline with a 2px offset. Search matches use a 3px radius and 2px horizontal padding.
Links use the accent and an underline offset of 0.18em. Selected actions retain explicit text or accessible state.

## Shared components

Buttons use an 8px radius, a 1px border, 16px horizontal padding, and a minimum 44px height.
A button label that does not fit wraps. It never loses text or widens the page, also at double text size. Icon buttons and toolbar controls stay on one line.
Outlined fields and buttons use ink3 or accent boundaries that meet at least 3:1 contrast in every enabled state.
Line and line2 remain decorative. Primary buttons use the accent and on-accent text.
Quiet text actions remain visibly identifiable without a forced box and can use a sunk hover background.
Fields use an 8px radius, 9px vertical padding, and 12px horizontal padding.
The header search uses a 10px radius and 44px space at either end for its controls.
Standalone touch controls are at least 44 by 44 CSS pixels, including arrows, copy, removal, movement, and chips.
Inline prose links and place markers use the [WCAG inline exception](https://www.w3.org/WAI/WCAG22/Understanding/target-size-enhanced.html).
They remain clickable without overlapping enlarged hit areas.
Small glyphs can remain visually compact within that target. Adjacent targets must not overlap.

A double click or a quick double tap has the result of one press if either press is on a control that opens a draft, on a confirmation sheet, or on a status control of a definition.
A double click on “Retire” only opens its sheet, for example, and a double click on a button of the sheet does nothing on the page below. A separate new press and the keyboard work at once.

Place markers use a 1.5px border and a circular shape of 1.45em, with a 0.7em number and weight 650.
Their accessible name is “place N.” Word-page markers link to the declared place rows.
For numbers above 20, use an outlined numeric badge with the same accessible name.
Equivalent 44px place-navigation controls can appear in the existing place strip or details.
Do not insert a new button beside each inline occurrence. Never overlap enlarged marker hit areas.
Literal circled characters remain text. The token, not its glyph, establishes a structured reference.

The judgment control contains an up arrow, net score, and down arrow.
The arrows have the accessible names Endorse and Oppose and expose `aria-pressed` for known, unambiguous state.
A selected arrow uses accent text and an accent-soft background. Repeating that action clears the judgment.
An explicit “Clear my judgment” action remains reachable in judgment details.
A known clear or absent judgment leaves both arrows unpressed. Unknown evidence does not mean a known absence.
Conflicted or unknown state never becomes an arbitrary pressed arrow. Pending local changes remain separately labeled.
The score title and accessible name include support, opposition, and direct reviewer count.
A disclosure exposes that breakdown through keyboard and touch. Hover is an additional route only.
An exact nonzero headline never rounds to zero. Use sufficient precision, scientific notation, or a signed small-value indicator with exact details.
“No judgments yet” requires a known zero direct-reviewer count, not a zero net score or unknown evidence.
Bounded results show ranges or unresolved order. Unavailable results never become zero.

The step bar uses Meaning, Type, Form, Places, Publish.
Its 24px numbered circles use a 1.5px border. The current step fills with accent and uses `aria-current="step"`.
Completed steps use an accent outline. Completion and current state have accessible text.
“Skip to the full editor” appears beside the step bar and preserves the draft.

Radio cards use a 12px radius and 1px border. A selected card uses a 2px accent border and adjusts padding by 1px.
Rafsi radio chips use an 8px radius and 12px horizontal padding, with the same selected treatment.
Native radio inputs remain keyboard accessible. Focus appears on the enclosing card or chip when its input receives focus.
AI tags use 1px vertical padding, 6px horizontal padding, a 4px radius, and accent colors.
AI suggestions provide “Use this,” “Dismiss,” and persistent undo after acceptance.
Named disclosures have a chevron, secondary label, and at least a 44px target.

## Search screen

The search surface corresponds to `/search?q=...&lang=en`.
A quiet definition-language select appears above the results. English is the initial definition language.
Each group shows its count once. One screen-reader-only region announces concise counts in displayed group order.
Local counts state the full total and the shown count when rows remain hidden. Each settled meaning update includes the last settled lexical counts before its meaning count.
The active view appears in the footer. Local or remote search mode lives in Settings.
The first remote request discloses the named server. Switching modes never uploads local query history silently.
When saved consent matches the current provider, scope, task, and fields, the line beside search reads “Meaning search on · Turn off”.
Before the reader makes a meaning-search choice, this line is absent and leaves no gap.
An older consent that does not match keeps “Meaning search needs consent · Turn off”. This keeps the lasting off action available before renewed consent.
Local mode keeps word and definition searches in the browser, while consented meaning search uses the server.
The off choice persists separately from consent and other AI choices.
After an explicit off choice, the line reads “Meaning search off · Turn on” when AI and a query profile are available.
Discovery updates preserve focus on the off control. A failed save and its later discovery keep that focus unless the reader moves elsewhere.
The controls keep the accessible names “Turn off meaning search” and “Turn on meaning search”.

A thin rule and 16px vertical padding separate the rows.
The first line shows the linked headword, italic rafsi, type, and selma'o for cmavo.
The second line shows definition text, place markers, and highlighted query matches.
The third line shows author attribution, month and year, and optional “notes.” The judgment control stays at the right end.
Rows with several definitions show the count on its own line below the attribution. Online, “See first” can share that line.
Meaning results keep “Matched definition” inside the attribution, before the judgment control.
Search cards have no reviewer disclosure or visible reviewer count. Score availability remains accessible on the judgment value.
“notes” opens that definition's notes. The definition count links to the word page.
Native authors link to their signing identity. Imported authors link to source-account evidence when available, without impersonating a signing identity.
The importer signer remains inspectable separately. A shared display name never merges the two.

Search order follows exact headword, exact gloss, exact component sequence, contiguous sequence, headword prefix, gloss prefix, ordered subsequence, and token matches.
One search box has no mode switch. Visible headings divide results into Lojban words, Definitions, and Similar in meaning.
Group headings use 13px text, weight 600, and ink3. The count appears beside the heading on the same line.
The short count keeps the full announced sentence as its accessible name, including when it receives focus.
The first group has 12px of space above it. Later groups have 20px.
Lojban words includes headword, segmented, pattern, and rafsi matches. Definitions includes gloss and text matches.
When every space-separated query word has an exact normalized headword, Lojban words comes first. Otherwise, Definitions comes first.
The eligible language index must hold each complete spelling. Pause periods, commas, and the `h` apostrophe alias use that same spelling.
Cmavo segments alone cannot establish a known word.
Pattern queries show only Lojban words. Each group keeps its own pagination and “Show all” action.
Meaning search needs one inline consent under the frontend's provider and scope rules.
The prompt reads “Find similar meanings too? Your search text goes to [server] and [provider].”
Allow and Not now appear below that sentence.
A closed Details disclosure names the server, provider, task, profile, fields sent, and duration of consent.
The reader can open it before Allow.
An unknown or unavailable provider keeps the neutral “Meaning search · Turn off” line for saved consent.
Details also explains the off choices and contains “Turn off meaning search”. Opening it sends no query.
When AI is off or meaning search is unavailable, that group is absent and leaves no gap.
The meaning group ends with a closed Search source disclosure. It contains the server, provider, snapshot, view, profile ID, and profile limits.
These details keep the meaning source distinct when lexical results use a local package.
The existing Search source and snapshot disclosure contains “Local search package from snapshot…” or “Searched on…”.
The upload notice stays outside that disclosure. The reader sees it before the first remote request.
Segmentation limits stay outside the disclosure.
Only a successful remote response receives the label “Searched on…”. A failed or offline attempt uses “Search server: …”.
Local search reports when the package lacks status for the chosen view.
Individual cards follow in query order for words outside exact or contiguous compound spans, with repeated identities grouped.
Subsequence matches keep those cards. A one-word query shows its exact word and prefix family before compounds that contain it.
Case and acute headword stress marks do not change the order.
If segmentation reaches a resource limit, a visible notice states that some sequence matches or word cards can be missing.
The notice stays through pagination and browser Back.
Each group ends with its remaining count and “Show all.” The page then shows “Missing a word for this? Add it” and the retired-results filter.
Lexical counts and these controls appear before meaning search finishes. Lexical expansion remains available while meaning work waits.
A rafsi query shows its word relation, for example “cku ← cukta,” and retains assignment conflicts.
No official badge appears. No identity, key prompt, or general activity feed precedes reading.

## Recent submissions screen

The page is `/recent`. The home page stays the search page.
The main column uses the search width of 40rem.
The heading, the introduction, the time note, and the delay note use the sentences in the frontend guide.
The controls are the checkboxes `Include retired results`, `New words`, and `Not yet reviewed by others`, and the button `Refresh`.
The checkboxes start off. The address keeps the choices when the reader reloads or uses Back or Forward.
Each row links the kind, the spelling, and the signing key.
A claim row also links the rafsi.
The seen time uses `YYYY-MM-DD HH:mm UTC`.
The receipt disclosure names the server and uses `YYYY-MM-DD HH:mm:ss.SSS UTC`.
Long spellings wrap. The page fits a screen 360px wide.
On a phone, the same column stays. The controls wrap onto the next line.
The reader presses `Show older submissions` to load the next part.
The page does not load that part by itself.
The page keeps its place.
Focus moves to the first new row.

## Word screen

The word surface corresponds to `/word/<word-id>?lang=en`.
Its heading shows the 44px headword, Crisa rendering beside it, type, and accessible copy control.
A lujvo composition line shows source words, component rafsi, and descriptive glosses when known.
The rafsi line shows assignments or “none listed,” with “claim one.” Language tabs show definition counts.
Reading language lists use readable names, including Lojban, Klingon, Tok Pisin, and Guaspi. They omit the test tag unless it is the active language.

Each definition block shows 21px prose, glosses, author, date, permanent event link, and judgment controls.
“N reviewers” opens reviewer identities, units, and influence-route details under the actual selected view. A zero count uses “Score details” instead.
A closed Source and scores disclosure follows the word content. It contains snapshot and view IDs and, in the site view, the local score comparison.
Personal calculation controls and score-availability warnings remain visible. Detailed identifiers stay in Source and scores.
While personal scores load, the page shows definitions in event order. If you chose to show your judgments first and they are available, those definitions come first. When scores arrive, the page updates scores, titles and notes in place. Score details can appear. Existing controls and open disclosures stay in place.
The definitions move into score order only while the reader has not started to read: no focus in the definitions or the sections that follow them, no pointer or key input on the page, no text selection, and no scroll into the definitions or the notes above them.
Otherwise the definitions stay where they are. A note near the top reads “Personal scores changed the order.” Its “Show in score order” button moves them into score order and moves focus to the first definition. The definition shows a visible focus ring, after a click or a key press, until focus leaves it.
While a judgment action for a target is in flight, Endorse, Oppose and the actions in Score details for that target stay disabled. After the record is saved, Endorse and Oppose stay disabled, and Score details offers no action, until they show the judgment from a history read that holds the record.
When several routes contribute, summarize them and expose the complete details. Do not claim one route as the whole explanation.
The explanation reads “The score adds the weight of each reviewer in your trust view.”
The current user's weight follows the calculation and personal overlay. It never comes from an illustrative reviewer table.

The place strip uses the sunk surface and lists each place number and its short gloss.
Missing descriptions offer “Add descriptions.” A revision notice names its proposer and provides “Compare.”
Source and History remain named disclosures. Source exposes original Lensisku text and numeric account evidence when available.
Each block includes “Revise.” A native definition that the selected key controls also has “Retire” or “Restore” there, as quiet buttons.
The byline ends with the link “This definition”. Its accessible name adds the first 60 characters of the text, or the event ID. A preview has no such link, because its record does not exist yet. The public status follows the byline in small text. The author's own status messages stand above these tools, in small text, with “Refresh status” when the page can be behind.
Retire and Restore open the shared confirmation sheet. It lists the definition, language, record and signing key as text, and long IDs wrap at 360px.
After the confirmation, focus moves to the definition and stays there through the refresh. After a cancel, it returns to the button.
Lower-ranked definitions retain the same block layout with secondary text.
After the last definition, offer “Add a definition,” “Add a translation,” and See also links.
Rafsi claims retain their separate pair judgments, status, conflicts, and rationale.

## Meaning screen, step 1

The first wizard screen uses two columns with a 40px gap when space permits.
The left column asks “What does the word mean?” and provides a meaning textarea, language select, and optional Lojban word.
Below the optional word field, show local morphology detection and the exact-word lookup state.
An existing word shows “Already exists”, a word link, its definitions, and “Add a definition”.
Without a usable local package, the lookup says “No usable local package is available for this language.” and offers an in-app consent dialog for the server check. A failed check offers a retry.
The right column is “Close in meaning,” with existing words and exact definitions.
Both columns can start from a 360px basis and stack at narrow widths.

“By words” uses a local package initially and does not inherit ordinary remote-search upload settings.
If that package is missing, the note links to Settings for download and offers a server search. When a local check takes more than five seconds, the panel also offers a server search while the check continues.
Changing the query words or language discards nearby results and errors. Each lookup reads the current language package, so a later download restores local suggestions.

An explicit remote lexical request opens an in-app dialog that names the server, the language, and up to six query words.
After consent, the panel asks for each word, pins the snapshot and view of the first answer, and offers a retry on failure.
“By meaning” also requires consent before any private text leaves the browser.
The best match offers “Add a definition” and “Revise this one.” Other matches offer “Use this word.”
The author can continue despite every match. The bottom action area shows “Saved in this browser” and “New word.”

A link for another word, meaning, or revision opens the page “A draft is already saved” instead of the form.
One sentence says that both choices keep the saved draft. “Continue my draft for ‘vlacku’ (en)” is the primary action.
The other action is “Keep my draft and start a definition for ‘cukta’ (en)”, or the same words for a meaning, a translation, or a revision. Each label is clear without the sentence, and long labels wrap.
A failed action offers “Try again” beside the other one. A change in another tab offers only “Check the draft”.

Underscores remain draft placeholders until the author approves their numbering.
The original meaning remains separate from later editable definition prose.
Places and the full editor fill an untouched definition automatically and ask only for numbering approval.
Existing prose and deliberate clears recorded by the current editor stay unchanged.
Older empty drafts without that record can refill from Meaning.

Each semicolon restarts blank numbering at 1. The displayed count is the highest place number in any part.
Unescaped circled numerals and `{place N}` reserve explicit numbers within each part. Blanks take the free numbers in order.

A closed help disclosure contains the escape explanation.
“Other language tag” appears only for “Other”, with focus kept on the language select.
Only a backslash before a circled character acts as an escape in Meaning. All other backslashes stay as typed.
The count reports places rather than occurrences.

## Type screen, step 2

The type screen asks “What kind of word?” and offers lujvo, gismu, fu'ivla, cmavo, cmevla, and Other radio cards.
Each card has one line of explanation and an example. Gismu classification does not require algorithmic generation.
Other exposes every remaining lexical kind that the format permits, including compound and letteral.
The card grid uses approximately 230px minimum columns where available, then one column on narrow screens.

The main column uses a 480px basis and the suggestion panel a 260px basis, with a 40px gap.
An explicit AI action can mark a proposal “AI pick” and show its reason. It does not select the type automatically.
“Have the spelling already? Type it in and skip the builder” opens manual entry.
A typed word preselects its detected type. Unknown analysis shows its diagnostics and leaves experimental types available.
An unconfirmed preselection follows spelling corrections. Confirmed choices stay selected until the author changes them.
Selecting or confirming a type clears its review notice.
Forward step links and the full-editor link also confirm the current type.
Cancellation of evidence removal keeps the previous selection visible.
One confirmation action opens Places for gismu and fu'ivla, the component builder for lujvo, or Form for the other kinds.
Beside confirmation, a typed gismu shows linked closeness warnings and an optional “Add source-language evidence” action.
The primary button names the selected next action, such as “Build the lujvo.”
Type changes preserve prose and annotations and require review before incompatible formation fields disappear.

The manual Form branch, step 3C, uses a spelling field and attributed morphology notes.
Cmavo also provide selma'o and an opt-in AI suggestion with its explanation.
Back returns to Type, and “Use <form>” continues to Places.
Direct navigation to Places preserves manual spelling, classification, and notes.

## Lujvo screen, step 3A

The main builder uses a 480px basis. The definition column uses a 300px basis, with a 40px gap.
The result card shows the 44px form with underlined component rafsi, construction score, and recovered components.
A typed lujvo offers a source-word selector when a rafsi has competing assignments. Its exact rafsi and joins stay locked.
An unknown source stays blank. “Continue without compound metadata” proceeds without source attribution.
Saving compound metadata requires an explicit source word for every part.
Its only candidate is the typed word. Builder actions ask before replacing a typed spelling.
Only rows from typed analysis use this fixed layout. Ordinary rows and saved rows with unknown origin stay editable.
A taken or available label names its snapshot and coverage limits. It never promises global uniqueness.
A construction score describes the stated algorithm. It does not guarantee readability or editorial endorsement.

Each component row includes move up, move down, word and gloss, permitted rafsi chips, lock, and remove.
Rows use 14px by 16px padding, 12px radii, and wrapped gaps of 10px by 16px.
Permitted long forms remain available. A displayed joining character stays separate from the selected component rafsi.

Each boundary offers automatic joins and the optional hyphens that the selected morphology profile permits.
Required hyphens remain visible and cannot be removed. A boundary with no optional choices needs no extra control.
An explicit choice updates the candidate spelling and construction score without changing component rafsi or definition text.
The result card distinguishes required and optional hyphens. A worse score never prevents selection of an otherwise valid form.

A component change that invalidates a join choice exposes that boundary for review instead of silently resetting it.
“Add a part” appears with “AI Suggest parts” and “AI Suggest a lujvo.”
Pressing Enter in “Add a part” adds the exact typed word or the single visible choice, ignores repeats of a held key, and returns focus to the field after every add. When two or more words match with no exact match, Enter adds nothing and asks the author to choose from the list.
“Other forms from these parts” opens a table of forms, component sequences, scores, and Use controls.

The right column shows current prose, preserved meaning, “AI Rewrite for <form>,” and the suggestion panel.
Accepted prose has undo. Human prose never changes solely because a component changes.
Locks, morphology profile, scorer versions, analysis of recovered components, and complete conflict review follow the frontend specification.
The bottom actions are Back and “Use <form>.”

## Gismu screen, step 3B

The source and candidate column uses a 520px basis. The selected-form column uses a 280px basis, with a 40px gap.

Source rows show seven columns: Language, Weight, Word, Said, Stem, Stem said, and Letters.
Language, Weight, Word, Said, and Letters map to signed source fields. Accepted Notes also enter the signed source.
Stem and Stem said stay private in the draft and AI log.
The [source input rules](frontend.md#step-3b-gismu-generator) define each column and its display for missing, Lojbanized, and IPA inputs.

The preset select offers documented CLL 1995, CLL 1987, twelve-language, and custom profiles when their sourced parameters exist.
Every named preset exposes pinned source evidence, resolved weights, normalization, and rule versions.
The screen's sample numerical results do not establish those parameters.

“AI Fill in source words” and “Add a language” appear beneath the source rows.
The candidate table shows rank, form, score, conflicts, and Choose.
Equal generation scores share a rank under the [formation evidence rules](format.md#etymology-and-formation-evidence).
Generation rank never becomes editorial rank.
The selected card shows its form, score, rank when known, per-language contribution bars, and zero contributions.
A non-top or manual form remains selectable. “Type a form yourself” never fabricates algorithmic evidence.

Rafsi claim controls identify every known competing word, or qualified absence of a conflict in the named snapshot.
“Why this one?” is optional. A conflict permits selection and requires acknowledgment at Publish.
Refreshing the conflict snapshot invalidates affected acknowledgments. Candidate score and editorial rafsi support stay separate.
The bottom actions are Back and “Use <form>.”

## Places screen, step 4

The top shows headword, type, definition language, and “AI Fill in places and glosses.”
The definition uses an actual accessible rich-text editor, with Place insertion, Word link, and typed circled-number guidance.
Places and operands use inline chips. Code and both link types use separate inline nodes.
The toolbar inserts places 1 to 3 directly. More places opens a six-column grid with places 4 to 50.
Each grid cell contains a native button. Declared places have an accent outline and the accessible name “Place N, declared”.
The grid fits the viewport height and scrolls internally. Arrow keys keep the focused row visible, including at 360 by 360 CSS pixels.
Escape closes the grid and returns focus to More places. Activating a place inserts it once and closes the grid.
The main definition toolbar stays visible above its editor. Other toolbars follow their editor in display and keyboard order.
They appear while their field group has focus and keep their space reserved.
Closing a dialog returns focus to its visible invoker or the editor.
Editor dialogs use `--surface`, a `--line2` border, a 16px radius, and the soft shadow `0 20px 60px rgba(0,0,0,.18)`.
Their backdrop is `#0008`. Cancel precedes the primary action, which stays on the right.
Place buttons use bold 15px digits inside drawn chip faces. Other actions use compact buttons, with Operand hidden until an operand exists.
The full typed-place hint appears once under the definition. Toolbar keyboard instructions remain screen-reader-only.
Editor place chips use 1.45em circles with wider badges for two digits and retain normal editor line height.
Selected chips use a 2px focus-token outline with a 1px offset.
New link labels use single-line inputs. Selected line breaks become spaces, as the dialog explains.
Existing multiline labels use multiline editing. Target-only edits preserve their exact stored labels.
Word link opens the “Link a word” dialog. Its accessible name starts with “Word link”.
The toolbar also offers code insertion.
Typed `___` and `__N__` convert on the final underscore. Backspace restores the typed characters.
Literal mode and text-only paste follow the frontend specification.
Glosses appear as removable chips with an add field. Every removal target meets the 44px rule.
Place rows show Description, Gloss, Kind of thing, and From, followed by “Add a place.”
Repeated field labels include the place number in their accessible names.
Before numbering approval, show each semicolon-separated part with its numbered preview and the places that it uses.
Keep this breakdown beside the numbering action after the app fills the definition.
The full editor preselects a detected type and preserves explicit type choices.
One closed “Developer details” disclosure sits at the bottom.
It contains the missing-default explanation, Fixed fields, and the JSON inspector.

The Places step and the full editor show a note above three declared places, for every word type.
Count each declared numbered place and count a repeating tail once. Null frames and constructed-predicate operands do not count.
Use the exact heading, text, and “More about places” help in the [frontend specification](frontend.md#step-4-places-glosses-and-supporting-fields).
The firmer text starts at six places. The note never blocks Next or Publish and requires no acknowledgment.
Offer “Hide for this draft” with a 44px touch target. Keep that choice in the local draft only, outside signed records.
Use the warning colors and a named disclosure for the help. Keep the text readable at 360 CSS pixels.

| Arity control | Format representation | Required behavior |
| --- | --- | --- |
| “Exactly N” | `{"mode":"fixed","count":N}` | Declare each place from 1 through N. |
| “N or more” | `{"mode":"variadic","minimum":N}` | Provide the required prefix and tail. |
| “Depends on context” | `{"mode":"context"}` | Keep explicit declarations without a completeness claim. |
| Unspecified structure | `frame: null` | Preserve uncertainty rather than guessing zero places. |

Kind of thing is a convenient view over the full `type_hints` schema.
It preserves alternatives, tags, custom HTTPS tags, abstractors, relation arity, and notes.
The mock menu's anything (referent), event, property, number, and unspecified choices are not a closed protocol enumeration.
Anything (referent) includes events, numbers, and other referents. Several alternatives can read “event or number”.
From edits `derivation`, with source word, nullable exact definition ID, source place, and explanation.
It does not infer a source place from array position.

Defaults and constraints, Notes, Examples, Etymology, and Sources start as named disclosures.
Etymology retains accepted formation evidence from step 3. The full editor opens every authoring section and exposes all format fields.
It also permits manual headword and type, grammatical operands, labels, and classification.
Fixed license values, derived identifiers, and generated provenance remain read-only.
The editor cannot fabricate import origin or another author's source evidence.
Typed circled numbers, literal paste, fixed and variable frames, and reference validation follow the frontend specification.
The bottom actions are Back and Review.

## Publish screen, step 5

The preview column uses a 460px basis. The publication panel uses a 300px basis, with a 40px gap.
The preview matches the word-page definition block, including place descriptions, glosses, sources, and formation evidence.
Below it, a conflict line identifies the current snapshot and every acknowledgment group, or the qualified absence of known conflicts.
Edit returns to the retained draft.

The panel names the signing identity and says “Signed with your key, with your endorsement.”
It does not promise permanent storage. Each new native definition carries the fixed CC0 expression, official URL, and empty `license.attribution` string.
The signed header issuer identifies the contributor. These fields remain read-only, and imported author attribution stays in separate source evidence.
New submissions (definitions, revisions, rafsi rationales, profiles, and report explanations) use CC0 1.0, while judgments, trust choices, and account links carry no own text and show no notice.
The shared linked notice reads “By publishing, you release your own text under CC0 1.0.”
Publishing expresses agreement without a separate checkbox. Imported text retains its source rights claim rather than a fabricated legacy CC0 choice.

An untested backup warning appears above Publish. It starts with the link “Test your key backup”. The author can test it or proceed after the required loss warning.
A root conflict line starts with its rule. Only a recorded run for the current spelling adds “New since the recorded run” or “Acknowledged in the recorded evidence”.
The panel names each configured recipient and states that failed delivery remains in this browser for retry.
The definition, author blessing, selected rafsi claims, and pair blessings persist as one intended local group before dispatch.
Separate receipts describe their outcomes.
Receipt confirmation of the envelope and matching required body opens the word page. The page shows accurate remaining state.
Delivery failure opens a clearly labeled local preview and the Not delivered marker.
Pending dependencies or index lag never become a false fully published state or automatic redelivery.

## Your key screen

The local identity page shows the name, public-page link, Edit public profile, and the full fingerprint.
Until a local recovery test succeeds, an amber banner says “Test your backup” and offers Test the backup and Download again.
The test decrypts the backup and makes sure that the recovered identity matches. Opening a file alone is insufficient.
The page offers lock state with Lock, Stay unlocked this session, Lensisku account link, and import another key.
Move to a new key and report a stolen key open the dedicated lifecycle flows.

The idle lock remains 15 minutes without a signing action, unless the explicit session setting applies.
Working keys remain in memory and passphrases never enter persistent browser storage.
The page explains that site code can misuse the key and that no reset or recovery exists without a backup.
Before the first public signature, one explanation states that judgments and public trust choices are signed public records.
It says “Undo adds a record. It does not erase the earlier public record.” Direct arrows need no additional modal or checkbox.
Lifecycle previews retain exact successor approval, causal frontier selection, missing evidence, and partial delivery from the frontend specification.
A compromise notice does not erase arbitrary later history. A handover does not provide a grace-period undo.

## Public identity screen

The public page shows the name, full fingerprint, signed biography, HTTPS links, and actual activity counts.
Known successor, profile conflict, or unavailable profile state remains visible.
Root status describes the selected view only. It never becomes an official badge or global reputation score.
Trust their judgments, Ignore their judgments, and Report abuse are separate actions.

The trust panel offers Just for me and Publicly, an all-judgments default scope, and a link to narrower scopes.
Public mode previews the exact subject and scope before signing.
Its explanation says “Signed. Others can build on it. It stays in history after you undo it.”
Private Ignore writes `overlay.blocked` with the selected identity and scope.
It blocks the identity and routes through it in the personal view.
It does not write an issuer-edge shun into `overlay.trust`.
Public Ignore signs `trust.set` with `value: "shun"`.
The personal view also applies the current user's effective public shuns as local blocks.
Abuse reports require category, explanation, and explicit public preview with the shared CC0 1.0 notice. Linguistic disagreement uses Oppose.

Recent lists dated actions with exact targets and an All activity link for this identity.
The page never substitutes invented dates, reviewer counts, or example identities for retained evidence.
The intended baseline curator uses an ordinary key and actual signed endorsements of baseline publications.
Its name and initial site-view root allocation require the approved roster and configuration.
An organization such as LLG has no protocol privilege.
Imported attribution remains with the original source author and importer signer. Imports never forge an organization endorsement.

## Trust screen

The view switch offers “Mine: site view + my choices” and “Site view only.”
People I trust and People I ignore list names, scopes, public or private labels, and applicable actions.
Public Undo signs clear and retains history. Private Remove changes local preferences.
Make public opens a deliberate preview and signs only after approval. Clearing a public choice does not clear an independent private block.

The explanation reads “Public choices are signed and stay in history after you undo them. Ignoring someone is not an accusation.”
Site view names the actual roots and publisher. Removing a root removes its starting allowance, not every possible incoming route.
Settings and history exposes allocations, Outward allowance (H), Passed on (alpha), rafsi threshold, exclusions, and work budget.
It also exposes exact view ID, imports and selections, account authority, witnesses, and available evidence.
H is an outward multiplier, not a route depth limit. Full transitivity remains part of the calculation.
Pin this version, Use another view, and Earlier versions retain the adoption and availability rules in the frontend specification.

## Not delivered screen

The page title is “Not delivered” and its route remains `/outbox`.
Its opening paragraph describes retained local records and automatic retry, qualified by the actual failure or refusal.
Each waiting record names its target and action, last attempt, next retry, Try now, and Stop retrying.

Stop retrying stops future attempts to all still-unfinished selected peers for that record.
The app retains signed bytes and receipts. The row stays listed with “Stopped” in place of the next-retry sentence.
It offers Resume and Save as file. The header marker counts waiting and stopped records and stays while either exists.
Stopping does not retract a public record or guarantee that an in-flight request stopped.

Offer Discard only for an unfinished stopped record when no later local own record reaches it through predecessor links.
When later records depend on it, explain this restriction and keep Resume and Save as file. A server copy does not lift this restriction.
Compromise notices, handover transfers, and handover acceptances must be delivered. Their stopped rows offer Resume and Save as file, without Discard.
The discard transaction refuses these lifecycle records and records that every recipient already accepted. It keeps their signed bytes, receipts, and lifecycle markers.
Discard asks first, then deletes the local signed bytes and receipts. It does not retract a copy that a server already holds.

The app removes the discarded ID and recomputes maximal own references from the remaining local graph.
Retained predecessors return to the local frontier when no remaining own record succeeds them.

Unknown delivery states explain that the client asks whether the record arrived before it sends the same bytes again.
The app stores bounded retry and backoff state. Connectivity return and reload resume eligible retries while the app is active.
The client respects Retry-After. A closed browser does not guarantee background delivery.
A known permanent refusal shows the server's reason and stays auto-paused until corrective action or explicit retry.

The page offers “Save them as a file” and states that browser clearing can lose local work.
Delivery completes only when the receipt confirms the submitted envelope and, when required, its matching submitted body.
Header-only acceptance retains a missing-body row. After lookup, an identical complete submission can supply that body.
Body refusal remains an unfinished delivery outcome. Accepted bodies with interpretation dependencies or index lag are delivered.
Delivered rows disappear. The header marker clears when no waiting or stopped records remain.
A direct visit to `/outbox` then shows a short empty state. Delivered records and independent peer receipts remain retained.
Resume uses the same bytes, selected recipients, and receipt lookup before retry, including after reload.
It never creates a new signature or silently changes recipients. Acceptance scenarios in the frontend specification cover this flow.
Normal transient sends do not appear here. Accepted pending dependencies and index lag remain accurate publication states elsewhere.

## Responsive and accessible behavior

At 360 CSS pixels, ordinary controls and prose fit without horizontal page scrolling.
Header groups wrap and the search field remains available. Footer links wrap without hidden navigation.
Wizard columns stack in source order. Type cards use one column when two no longer fit.
Place fields stack at narrow widths rather than retaining the desktop three-column grid.
Long headwords, identity fingerprints, labels, and right-to-left text never force page overflow.

Wide gismu tables can scroll inside a labeled keyboard-accessible region, or use a stacked alternative.
Tables provide header cells and retain the association between each value and its column.
Sticky action bars reserve sufficient content space. The final field, footer, and focused control remain reachable without overlap.
Scrolling, zoom, and virtual keyboards must not hide the active editor behind the bar.
An implementation can use ordinary-flow action bars when sticky behavior cannot meet those requirements.

Every input has a persistent label. Hidden radio inputs show visible focus on their enclosing control.
Dialogs restore focus and disclose provider, declared tasks, and data scope before the first AI request.
Changed providers or expanded scopes require new consent. AI failure never blocks manual editing.
Status changes use noninterrupting announcements. Reduced motion and screen-reader behavior follow the frontend acceptance requirements.
Critical delivery, authority, storage, and conflict state remains accessible despite the compact layout.

## Evidence and sample data

The [design canvas](https://claude.ai/artifact/RA67uPNTP1oiVoSmks6Fsi) is an optional, informative reference.
This document contains the requirements independently of canvas access.
Its twelve screens are Search, Word, Meaning, Type, Lujvo, Gismu, Places, Publish, Your key, Public identity, Trust, and Not delivered.
Their layout and palette inform this document. Their canvas scripts and runtime-dependent HTML are not application code.
The behavior and corrections in these specifications take precedence over illustrative screen omissions.

Example identities, fingerprints, scores, reviewer counts, dates, revisions, and undelivered records are not operational fixtures or trust roots.
Deployment names, roots, witnesses, biographies, and recipient names come from actual configuration or records.
Named generation presets require sourced, pinned parameters. Sample numerical outputs never become an independent algorithm oracle.
The launch roster and baseline identity name remain separate approval decisions.
