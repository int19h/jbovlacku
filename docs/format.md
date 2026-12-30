# Jbovlacku repository format and tooling

This specification defines target behavior for format version 1. It does not claim that every requirement exists in the prototype.
The [frontend specification](frontend.md) defines the web app. The [implemented scope](implemented-scope.md) describes what the prototype does today.

## 1. Scope and authority

The format covers Lojban definitions, revisions, rafsi assignments, identities, and public editorial decisions.
Phrasebooks, collections, wiki pages, and mailing-list archives remain outside the scope.
A publication is an immutable dictionary claim. An event is an immutable signed action.
A body contains the longer content of an event. A header contains its control fields.

Independent servers exchange events and retained bodies. Each server chooses its admission and retention policies.
No server, root list, morphology parser, or ranking view has mandatory authority across the network.
A view is a chosen policy for interpreting editorial influence. Different frontends can choose different views over identical records.

Signatures identify keys. They do not prove distinct people, expertise, personal names, or linguistic correctness.

The same accepted event set and policy produce the same logical state. Arrival order, Git line order, and wall clocks never settle conflicts.
Missing data remains missing. A server cannot claim that its inventory contains every event in the network.

## 2. Storage decision

Version 1 uses portable SSHSIG signatures over canonical JSON headers. Bodies use content hashes.
Git is a specified repository carrier. HTTP is another carrier for the same signed events.
Author signatures survive Git history changes and export to ordinary files. Git commit signatures authenticate repository snapshots only.

This choice retains established OpenSSH signing infrastructure. It does not introduce a cryptographic algorithm.
It also permits client signing and HTTP exchange without a Git process.
A normal clone provides readable JSONL. A dictionary merger supplies set-union semantics that ordinary text merging does not provide.

## 3. Bytes, identifiers, and signatures

All JSON uses UTF-8 and RFC 8785 canonicalization. Reject duplicate object keys, invalid Unicode scalar values, and noncanonical stored bytes.
Strings can contain noncharacters unless a field excludes them, although RFC 8785 builds on I-JSON, which forbids them.
HTTP transport can use ordinary JSON whitespace and key order. Receivers reject duplicate keys and canonicalize enclosed objects before computing signed inputs.
Stored objects must already use canonical bytes. Canonicalization cannot repair a wrong signature, forbidden field, or invalid value.

Numbers are integers within the JavaScript safe integer range. Exact decimal quantities use strings.
Transport accepts mathematically integral decimal and exponent forms, such as `1.0` and `1e0`. Canonicalization writes these values as integer tokens.
Receivers must reject genuine fractions before binary64 rounding can turn them into integers. Stored JSON remains strictly canonical.

Reject an unknown envelope or header field, record version, key type or signature algorithm. An invalid envelope cannot be a predecessor. Each object requires all fields except those it declares optional.
A valid header with an unknown action, extra action field or unknown action variant keeps its causal position. Its action is inert.
An unknown body field or variant invalidates that body. A valid register header keeps its effect under section 4.
An unknown view calculation is an unknown body variant. It also leaves scores unavailable. Never fall back to a parent. An unknown conversion rule gives no judgment target.

A record has three levels of validity:

| Level | Faults at this level | Result |
| --- | --- | --- |
| Envelope | The JSON, fields, values, and size of the envelope and of its header, except the fields and values of the action. The signature. | Reject the complete record. |
| Action | The fields, values, and array limits of the action. Content that is absent or present against the table in section 5. | The action is inert. No body is valid for it. |
| Body | The JSON, fields, values, and limits of the body, and each disagreement with its action. The shared limits for event references and rich text nodes. | The body is invalid. |

These levels depend only on the record itself. A rule about other records, such as the ancestors of a compromise or the target of a judgment, decides the effect of a valid action.

Only declared open maps accept arbitrary keys. These include source originals, attribution date labels and derived-profile parameters. Their value and size rules still apply. A rule for a named field never applies to a key of an open map that has the same name. A reader never discards a field to make a record valid.
Every new optional field must define absence. A new reader must preserve the meaning of every earlier omission.
Invalid v1 bytes stay invalid in v1. Giving them effect, rejecting valid bytes or changing their meaning requires a new format version. Missing evidence, local refusal and unfinished work do not make bytes invalid.
A later format version adds content through new action kinds in headers that keep `version: 1`. Header `version: 2` is only for a change of the envelope, the signature or the IDs. A v1 reader rejects a v2 envelope. A v1 event that names it as a predecessor has incomplete history. A later version never gives a v1 kind name a second meaning. A new kind never replaces the value of a v1 register.

Identifiers have these forms:

| Identifier | Derivation |
| --- | --- |
| Identity | `ed25519:` plus 64 lowercase hexadecimal digits for the public key. |
| Body | `sha256:` plus SHA-256 of its canonical JSON bytes. |
| Event | `jve1:` plus SHA-256 of `jbovlacku-event-v1\n` followed by canonical header bytes. |
| Virtual definition | `jvv1:` plus SHA-256 of `jbovlacku-virtual-definition-v1\n` followed by canonical descriptor bytes from section 7. |
| Word | `jvw1:` plus SHA-256 of `jbovlacku-word-v1\n` followed by canonical word-object bytes. |
| Rafsi pair | `jvr1:` plus SHA-256 of `jbovlacku-rafsi-v1\n` followed by canonical pair-object bytes. |
| View | The event ID of a `view.publish` event. |

The `\n` notation above means one LF byte. Hash inputs contain no trailing LF unless specified.

Version 1 uses Unicode 16.0.0 for normalization, combining classes, unassigned scalars (Cn), controls (Cc) and white space (White_Space). Noncharacters are in Cn.
Before normalization, reject any unassigned scalar in a Lojban word object’s `spelling` or in a rafsi assignment’s `rafsi`.
Private-use scalars keep their Unicode 16 properties. An unassigned scalar in other text has combining class 0 and no decomposition. Preserve other text as supplied unless a field requires normalization.
Use the same tables for the plain spelling, references, conversions, accent placement and word boundaries in the `zei` rule.

A writer prepares typed or imported text once, before it signs the text or derives an ID from it:

| Text | Preparation |
| --- | --- |
| Typed spelling of a word or rafsi | Refuse the text if it contains an unassigned scalar. Remove White_Space at both ends, then compose to NFC. |
| Typed profile name | Remove White_Space at both ends, then compose to NFC. A name permits unassigned scalars. |
| Imported word spelling | Refuse the text if it contains an unassigned scalar. Compose to NFC and do not trim. |

Preparation makes no other change. For example, trimming removes U+0085 but keeps U+001C, U+180E and U+FEFF, which are not White_Space.
A successful preparation does not make a spelling valid. The result can be empty, for example. Apply the field rules to it afterward.
Never prepare a signed value again. A reader checks it without changing it, and a reference to it copies it exactly. Text that a person submits in an edit form is typed text.

Where an array requires sorted strings, compare their unsigned UTF-8 bytes in lexicographic order. Compare sort tuples field by field. Preserve numeric ordering, prescribed canonical-byte ordering and the order of all other arrays. RFC 8785 governs object keys.

Signed HTTPS addresses use this ASCII subset of [RFC 3986](https://www.rfc-editor.org/rfc/rfc3986#appendix-A). The subset applies to non-null `url` fields in rich text links, source references, and licenses, to profile links, and to custom type tags. It also applies to the `id` of an algorithm, morphology, or scoring object. Match the whole string. Quoted literals are case sensitive. `*` means zero or more, `?` means optional and `|` separates choices.

```text
address = "https://" host (":" port)? ("/" unit*)* ("?" tail)? ("#" tail)?
tail    = (unit | "/" | "?")*
unit    = letter | digit | one of "-._~!$&'()*+,;=:@" | "%" hex hex
host    = label ("." label)* | IPv4 | "[" IPv6 "]"
```

Letters are A–Z and a–z, digits are 0–9, and hex adds A–F and a–f to digits. A label is nonempty and starts and ends with a letter or digit. Only letters, digits and hyphens may occur within it.
An all-digit final label requires IPv4. Reject a final label consisting of `0x` or `0X` followed by zero or more hex digits.
IPv4 has four decimal octets (0–255) separated by dots. A port is decimal 1–65535. Neither permits leading zeros on a multi-digit number.
IPv6 has eight groups of one to four hex digits separated by colons. A single `::` may replace one or more consecutive zero groups, including at either end.
A canonical origin ends after the host or port. It is lowercase and omits port 443. For an IPv6 host, first write all eight groups, each with the fewest digits. Then replace the longest run of two or more zero groups with `::`. Break ties to the left.
Never rewrite a signed string. No credentials are allowed. Apply the same rule to a legacy or import-set source beginning with `https:` in any ASCII case.

A word object contains exactly `language: "jbo"` and `spelling`.
A rafsi pair object contains exactly `word`, as its word ID, and `rafsi`, as its spelling.

A strict spelling is nonempty NFC text without unassigned scalars, without controls, and without White_Space at either end. White_Space inside it is permitted, unless it is a control.
A word spelling must be strict and contain at most 256 UTF-8 bytes, including its acute marks. The rafsi spelling in a pair object must be strict and contain at most 64 UTF-8 bytes.
Preserve case, apostrophes, periods, and internal spaces.

Acute accents mark display stress on cmevla vowels or consonants. They never change word identity or parsing.
For a word ID, normalize the spelling to NFD, remove U+0301 COMBINING ACUTE ACCENT, then normalize the remainder to NFC. The result is the plain form.
Hash a canonical word-object copy with that plain spelling. This removes both precomposed acute forms and combining acute marks.
Keep every other diacritic. A spelling is plain if it equals its plain form.

Check the placement of acute marks in the NFD form of every word spelling. Each U+0301 must immediately follow one of `abcdefgijklmnoprstuvxyz` or its ASCII uppercase form.
For example, `ý` is valid. U+0301 after `h`, a digit or a comma is invalid. U+1E17 (`ḗ`) is also invalid, because its NFD form is U+0065 U+0304 U+0301 and U+0301 follows U+0304.
These rules keep earlier unaccented word IDs unchanged. Case and the other spelling distinctions above still affect identity.

Each definition keeps its accented display spelling in its existing `word.spelling` field.
Different definitions of one word can supply different display stress. A reader shows the spelling from the definition that it displays.
This field keeps the display claim with its definition and needs no second spelling field or new absence default.
The body hash, signature, exports, and retained bytes use the exact accented body. Only the word-ID preimage uses the plain copy.
Word references use the same word-ID normalization. They can copy display marks without asserting a lexical class.
Admission checks their acute placement but does not classify referenced words.
The rafsi spelling of a pair object can contain acute marks. The pair object keeps them, and the placement check does not apply to them.
Rafsi claims require plain spellings without acute marks in both `body.word.spelling` and `body.rafsi`, so no claim can assert such a pair.
Clients remove display stress from a legitimate name source before they construct its rafsi claim.
A rafsi spelling itself gains no accent alias.

Search aliases do not change word identity. Morphology disagreement does not invalidate a word.

The SSHSIG message M equals the event hash input, including its domain prefix and single LF separator.
SSHSIG hashes M with SHA-512. Ed25519 signs the SSHSIG signed-data structure, not M directly and not the event ID.
Use SSHSIG version 1, namespace `jbovlacku-event-v1`, hash name `sha512`, and a reserved SSH string of length zero.
An SSH string contains a four-byte unsigned big-endian length followed by that many bytes.
The signed-data structure concatenates `SSHSIG`, the namespace string, the empty reserved string, the hash-name string, and the 64-byte digest string.

The stored blob concatenates `SSHSIG`, version as four big-endian bytes, and the public-key, namespace, reserved, hash-name, and signature SSH strings.
The public-key string contains SSH strings for `ssh-ed25519` and the 32 public-key bytes.
The signature string contains SSH strings for `ssh-ed25519` and the 64 signature bytes. The complete stored blob has no enclosing SSH-string length prefix.
The SSH key type and signature algorithm are `ssh-ed25519`. Certificates and other key algorithms are outside version 1.

The SSHSIG structure must parse completely, without trailing bytes. The SSH public key must equal the header identity. The signature field stores the complete binary SSHSIG blob as RFC 4648 section 4 base64, with padding and no line breaks.
Reject base64url alphabets, missing padding, and nonzero unused trailing bits.
The CLI can convert that blob to standard OpenSSH armor without changing its meaning.

Use established Ed25519 and SSHSIG libraries. Do not implement curve arithmetic as application code.
The acceptance profile requires canonical point encodings, a scalar below L, and a nonidentity public point in the prime-order subgroup.
The signature point must belong to that subgroup. Use the uncofactored Ed25519 verification equation.
All implementations must pass the shared boundary vectors before interoperability claims.

A platform verifier that cannot establish this profile needs an additional compatible library.
This profile deliberately accepts a stricter subset than some generic Ed25519 verifiers.
OpenSSH signing interoperability does not make its verifier alone the acceptance oracle for malicious boundary inputs.

An envelope contains exactly `id`, `header`, and `signature`. The ID is derived, not an independent authority.
Duplicate envelopes represent one event. Different valid signatures over the same header do not create additional actions.
For a deterministic carrier export, select the smallest valid signature by decoded-byte lexicographic order among the available variants.

Invalid variants are rejected without quarantining an existing valid event. Collision handling compares canonical headers, not complete envelope bytes.
A digest collision between different canonical headers is a hard integrity failure. Quarantine both values rather than choose one.

```json
{
  "id":"jve1:<64 hex digits>",
  "header":{
    "version":1,
    "issuer":"ed25519:<64 hex digits>",
    "previous":[],
    "nonce":"<32 hex digits>",
    "action":{"kind":"identity.merge"},
    "content":null
  },
  "signature":"<base64 SSHSIG blob>"
}
```

Angle-bracket values in examples are placeholders, not valid production records.
A header contains exactly the six fields shown. `previous` is a sorted, duplicate-free array of this key's preceding event IDs.
`nonce` contains 16 random bytes as lowercase hexadecimal. It distinguishes intentional identical actions.

`content` is null or `{"hash":"sha256:...","bytes":123}`. The byte count measures canonical body bytes. A header is invalid if this count exceeds the body limit below.
Bodies contain no authoritative timestamps. Optional author dates in provenance remain descriptive claims.

Limits are part of this version:

| Item | Limit |
| --- | --- |
| Canonical header | 16 KiB |
| Complete envelope | 20 KiB |
| Canonical body | 256 KiB |
| JSON container depth | 32 |
| Own predecessors | 64 |
| Other event references | 256 |
| Definition parents | 16 |
| Rich text nodes | 8,192 per body |
| Place declarations | 256 per definition |

Count each occurrence in a field typed as an event ID in the action and its body, even repeated IDs.
The limit of 256 includes a virtual base and an account claim’s prior period. Only header `previous` has a separate budget. Do not count opaque source values, date labels or arbitrary strings.
Each paragraph list and each paragraph can contain at most 8,192 entries. All rich text in a body shares the limit of 8,192 inline nodes.
Each gloss list, example list and list of place defaults permits at most 8,192 entries.
A view permits 10,000 exclusions, 64 witness keys and 8,192 import entries.
View parents, each exclusion’s evidence and observation markers each permit at most 256 IDs within the shared budget. The byte limits also apply.

These limits protect parsers. A server can impose stricter admission limits, but it must identify them as local policy.
Large legacy rows require retained source files and an explicit incomplete-import notice. An importer never truncates them silently.

## 4. Causal order and acceptance

A predecessor must use the same issuer key. All predecessor envelopes must pass signature and header rules.
A first event has no predecessors. Multiple first events represent concurrent branches, not multiple identities.
A client names all known maximal own events, within the limit. It can first publish merge events to combine a larger frontier.

A frontier is a set of maximal known events. A merge event changes no editorial state.

Event B follows event A when B reaches A through own predecessor links.
Foreign publication parents and target references do not establish own causal order.
A client retains unresolved predecessor IDs and reports them as pending. It never invents a missing predecessor.
A cycle, foreign-key predecessor, or invalid dependency blocks that causal branch. Independent identities remain usable.

A known missing or refused own predecessor makes that issuer's history incomplete. Its continuity group is suspended from judgments and outgoing trust.
The evaluator also removes its starting allocation and incoming routes, without redistributing their shares. This prevents known gaps from reviving stale opinions.
Native publication status controlled by an incomplete group is uncertain. Imported publications and explicitly adopted view bodies retain their separate rules.

Before publishing suspended-group scores, a server attempts retrieval from every configured peer within its declared synchronization deadline.
Results list incomplete identities and describe any numerical score as conditional on their suspension. Each suspension names the event that exposed its missing predecessor.
Gap suspension prevents known partial history from reviving stale opinions. It does not detect a peer that omits both newer events and their predecessors. A complete local inventory cannot prove absence of hidden remote events.

Acceptance has separate stages:

1. Make sure that sizes, encodings, hashes, and signatures satisfy section 3.
2. Resolve own predecessors and action references.
3. Determine key lifecycle authority under section 6.
4. Determine whether the action has the required target and body schema.
5. Apply the action to the logical state and rebuild affected indexes.

A signature-valid header can carry an invalid action. Retain its causal position, but give the action no effect.
Its descendants do not inherit the action's semantic error. An invalid envelope cannot serve as a valid predecessor.
A missing definition body prevents that definition from becoming a readable candidate. It does not imply withdrawal.

An absent or invalid explanation body cannot hide a signed clear, curse, shun, or replacement value in a valid header.
A valid register header occupies its causal position even when its required body is missing or malformed.
Unavailable profile content never restores an older profile. An unavailable adopted view body makes its scores unavailable, without parent-view fallback.
A publication with a missing or invalid body remains unavailable as content. Header validity and body availability remain separate.

Server receipts separate admission, interpretation, and body availability, as specified in the frontend API contract.
Interpretation is effective, pending, suspended, inert, or unavailable. The first line that applies to an action decides its interpretation:

| Line | Action | Condition | Interpretation |
| --- | --- | --- | --- |
| 1 | Any action | The action is invalid. | inert |
| 2 | Publication, view, profile, or observation | Its body is missing or invalid. This row does not apply to a publication excluded under row 9. | unavailable |
| 3 | `judgment.set`, `status.set`, `import.status`, or `bridge.set` | Its target is unknown. | pending |
| 4 | The same four actions | Its target is known but does not suit the action. | inert |
| 5 | `bridge.set` with the value `managed` | No known imported definition has an account link that the selected view accepts and that establishes the bridge under section 11. | pending |
| 6 | `import.status` | No valid body of the selected view is known. | unavailable |
| 7 | `import.status` | The selected view has `account_authority` false, or the action has no permission as defined below. | inert |
| 8 | Any action | Its own history is incomplete. This row does not apply to a publication excluded under row 9. | pending |
| 9 | Publication or view | A transfer with a complete own history or a resolved compromise cutoff excludes it under section 6. | inert |
| 10 | Publication | Its key has a pending compromise cutoff. | suspended |
| 11 | View | Its key has a pending compromise cutoff. | suspended |
| 12 | Any action except a publication, view or compromise notice | A key in its continuity group has an incomplete history or a pending compromise cutoff. | suspended |
| 13 | Any action except a publication, view, merge, transfer, acceptance or compromise notice | A transfer with a complete own history or a resolved compromise cutoff excludes it under section 6. | inert |
| 14 | Any action | No earlier line applies. | effective |

A publication is a `definition.publish` or `rafsi.publish` action. Only the actions in line 2 use their own bodies to decide interpretation.
An action's own history is incomplete if a predecessor at any depth is missing or belongs to another key.
A key that takes part in no accepted transfer forms a continuity group of its own.

Each valid compromise notice has its own cutoff. It is pending exactly while the notice's own history is incomplete. A key can have both pending and resolved cutoffs. Section 6 determines which events to retain.

A target event is known if its header is known. A pair is known if a known rafsi publication with a valid action names it, even without its body. A virtual target is known if its base event is known.
Sections 5 and 11 say which targets suit each action. An event with an invalid action suits none. A virtual target whose base is a definition with a missing body suits the judgment.
A `status.set` suits a native publication of its own key. It also suits one of another key that its history reaches through matching transfer and acceptance events, even if that continuity is contested.
A `bridge.set` suits a native definition of its own continuity group. If the source has another word or definition language, the target still suits, but a `managed` value stays pending under line 5.

An `import.status` has permission if both of these conditions hold:

- The target has a valid body that names a numeric source account with source-id evidence.
- Among the valid `account.set` actions for that origin and account in the strict causal past of the `import.status` action (section 11), exactly one is maximal. The `claim` field names that event and the event has `value: "claim"`.

So a missing claim or a missing target body gives no permission. Observation evidence is separate from this permission test. Section 11 determines the effect of carried decisions on imported status.

A receipt can also name reasons from later lines. They do not change the interpretation. An incomplete history suspends the influence of its group even if an earlier line decides a receipt.
Rejected encoding or signatures never become admitted events. Local withholding is an availability decision, not an editorial verdict.

Local admission refusal is separate from an invalid signature. No peer's invalid event invalidates a complete repository.

## 5. Action catalog and registers

A register holds one actor's replaceable opinion. Historical events remain immutable.
For a register, retain actions without a causally later action for that same register.
A later action replaces an earlier action even without a clock or explicit replacement list.
Unrelated later actions do not replace it. This rule uses the same-key causal graph and accepted succession links.

If all maximal values agree, count that value once. If they disagree, the register is conflicted.
A resolution follows every known conflicting head and states the desired value again.
A newly discovered concurrent branch can reopen the conflict. The client must show that change.

The following table defines all version 1 actions. Objects contain exactly their listed fields.
`kind` appears in every action. Required content refers to the body, not an extra header field.

| Kind | Other action fields | Content |
| --- | --- | --- |
| `identity.merge` | None | Null. |
| `identity.profile` | None | Required profile object. |
| `identity.transfer` | `successor` identity | Null. |
| `identity.accept` | `transfer` event ID | Null. |
| `identity.compromise` | `safe` sorted, duplicate-free array of 0 to 64 event IDs | Null. |
| `definition.publish` | `word`, `language`, `parents`, `origin` | Required definition body. |
| `rafsi.publish` | `word`, `assignment` rafsi-pair ID, `origin` | Required rafsi body. |
| `judgment.set` | `target`, `value`, and `virtual` only for a virtual target | Null or explanation body. |
| `trust.set` | `subject`, `scope`, `value` | Null or explanation body. |
| `status.set` | `target`, `value` | Null or explanation body. |
| `import.status` | `target`, `claim`, `value` | Null or explanation body. |
| `report.set` | `subject`, `category`, `value` | Required reason for `report`, otherwise null or explanation. |
| `account.set` | `origin`, `account`, `value`. Claims also require `previous`, `carry` | Null or account locator body. |
| `account.observe` | `origin`, `account`, `claim`, `result` | Required observation body. |
| `bridge.set` | `origin`, `source_definition`, `target`, `value` | Null or explanation. |
| `view.publish` | `parents` view IDs | Required view body. |

`word` is a word ID. `language` must have well-formed BCP 47 syntax, as defined in RFC 5646 section 2.1. It must use lowercase ASCII and contain at most 63 bytes.
No IANA registry membership test applies. Registry changes must not change the validity of signed records.
An importer retains unmapped legacy language codes separately. It never silently merges simplified English into English.
Publication bodies must agree with their action's word and language.

Origin is `native` or `import`. A native definition body omits legacy or sets it to null.
A native rafsi body still requires explicit legacy null. An imported body requires a legacy object.
Imported definitions permit import.status through accepted source-author links under section 11. An importer signature alone grants no withdrawal authority.
Imported rafsi claims have no author status control. The pair rule below covers both native and imported claims.

A definition parent must name a definition with the same word ID and definition language. A wrong parent invalidates only that edge. Use a source reference for a derivation from another word.
Missing parents keep lineage unresolved. They do not block a complete publication body or its judgments.

An identity profile contains `name`, `bio`, and `links`. The name is at most 80 Unicode scalar values. It has no other rule, so it can contain unassigned scalars.
The biography uses rich text. Links are HTTPS strings, at most eight.
A profile register belongs to the actor. Accepted succession gives the successor the same profile register. Conflicting profiles show the fingerprint and both claims.

A missing newer profile body does not restore an older profile as current. It shows unavailable profile content.

An explanation body contains exactly `text`, as rich text. It does not affect the verdict.
The judgment register key is actor plus target ID. Values are `bless`, `curse`, and `clear`.
A stored definition target is its exact publication ID. A virtual definition target is its exact `jvv1:` ID.
A rafsi target is its immutable pair ID, shared by all publications asserting that pair.
A valid judgment that names an event stays pending until the target envelope arrives. Only a valid `definition.publish` action makes an event a suitable target. For every other event, including a rafsi publication, the judgment is inert (`invalid_target`), even if the voter's history has a gap. It writes no register and affects no score. Never redirect it to a pair.
A target that is not an event ID, a pair ID, or a virtual ID makes the judgment action invalid.

`target` remains a string. For a virtual target, the action requires `virtual`, the descriptor defined in section 7.
For event and rafsi targets, the action omits `virtual`. Null is not an omission.
The descriptor's derived ID must equal `target`. This requirement also applies to `clear` judgments.
The descriptor's base event counts toward the other-event-reference limit and follows ordinary dependency resolution.
The descriptor does not create a second register key. Identical virtual IDs share one register across spelling aliases.

Without an authentic base envelope, the judgment remains pending.
An invalid descriptor or a resolved base that fails the definition or conversion rules makes the action inert.
An authentic base header without available content leaves the virtual candidate and its scores unavailable.
Unknown rule versions, a non-definition base, and unsupported place permutations supply no effective judgment target.
An inert action still retains its causal position under section 4 without asserting a verdict.
A valid judgment header with unavailable base content never falls back to an earlier verdict.

Judgments on a rafsi pair assess the assignment, not a particular publisher or rationale. Publication itself supplies no implicit blessing.
A conflicted judgment contributes zero. A clear contributes zero and remains visible in history.

The trust register key is actor, subject key, and exact scope. Values are `heed`, `shun`, and `clear`.
Section 8 resolves overlapping scopes. Self-trust records have no effect because self-influence is implicit.
The native status.set register key is publication ID and its controlling author. Only native definition and rafsi claim publications permit status.set.

Values are active and deprecated. Imported definitions use the separate import.status action.
Only the original signer or an accepted successor controls status. Imported attribution does not grant a historical username that authority.
Without a native status action, a native publication is active. Section 11 defines the corresponding imported-definition rule.

Conflicting status makes a publication unavailable for ordinary ranking until resolved.
Deprecated definitions retain judgments, but those judgments contribute zero while deprecated.
Restoring a definition reactivates its existing judgments. A rafsi claim status instead affects pair eligibility, as specified below.
Virtual definitions have no independent status register. A `status.set` or `import.status` action targeting a virtual definition is inert.
Section 7 defines how a virtual definition follows its exact base publication's status without moving judgments to a revision.

A rafsi body contains `word`, `rafsi`, `rationale`, `sources`, and `legacy`.
Its word is the same word-object shape as a definition. Its rationale uses rich text without place or operand nodes.
Sources use the source-reference array. Legacy is null or the import object in section 11.

`word.spelling` and `rafsi` contain no acute marks.
`rafsi` is one strict spelling of at most 64 UTF-8 bytes, as section 3 defines it. Syntax analysis is an attributed tool result, not admission authority.
Different claims for the same rafsi can coexist. Withdrawal of one definition does not withdraw a separate rafsi claim.
**Rafsi pair eligibility**

Use one snapshot and one view. For each word ID and pair ID, the claim gate uses only `rafsi.publish` headers whose `word` and `assignment` match both IDs respectively. The definition gate uses all `definition.publish` actions for that word ID, in every language. Ignore display filters.

For both gates, first remove records with invalid actions, imports outside the view (section 8), and publications whose receipt is inert or marks them as outside retained history (`outside_retained_history`). Also remove any publication whose authenticated body is invalid. Keep the remaining records even when a body is missing or import selection is undecided.

A complete record needs an effective receipt and a valid, available body. An import also needs confirmed selection without a conflict (sections 8 and 11). Use the publication's status in this view.

Apply these tests in order to each set after removal. Use the first that applies.

1. **Open** if at least one complete record is active.
2. **Certainly closed** if the set is nonempty and every record is complete and deprecated. For the definition gate only, this also requires every selection named by the view to be available and every event in those selections to have an admitted header.
3. **Unresolved** otherwise. This includes an empty set. A pending or suspended receipt, a missing body, or a conflicted, uncertain or unavailable status prevents closure. It cannot override an active complete record.

| Claim gate | Definition open | Definition certainly closed | Definition unresolved |
| --- | --- | --- | --- |
| Open | `eligible` | `inactive` | `unknown` |
| Certainly closed | `inactive` | `inactive` | `inactive` |
| Unresolved | `unknown` | `inactive` | `unknown` |

Apply the result to all valid claim actions in this group except imports outside the view and claims outside retained history, even if no claim remains after removal. This changes neither validity nor status. Imports outside the view keep `not_selected` unless section 6 excludes them. In that case keep `not_selected` as a reason.

Keep the pair's judgments in all three states. Only an `eligible` pair can win automatic assignment. For an `unknown` pair, section 8 uses the retained judgments to test competition. An `inactive` pair does not compete.

Deprecating one claim affects only that claim. A new claim for the same pair uses the same judgments. Apply both gates again. Changing the word ID or the rafsi creates a different pair and transfers no judgments.

Derive the word ID from body.word under section 3. Construct the pair object from that ID and body.rafsi.
Its derived pair ID must equal the action's assignment ID. Never hash the complete claim body as the pair preimage.

Source selections restrict only imports. View exclusions remove influence without removing publication content or an author's control over native publication status.

Retired definitions and rafsi assignments remain available for historical interpretation. Retirement does not rewrite existing compounds. Without an active definition, a view supplies no current meaning for use in new compounds.

A report names `key-compromise`, `fabricated-identities`, `spam-flooding`, `impersonation`, or `other`.
The report register key is the reporting actor, the exact subject key and the category. Values are `report` and `clear`.
A report with an unavailable reason remains an allegation labeled “reason unavailable.” It supplies no automatic exclusion.
Reports are allegations. They never revoke signatures, appoint successors, or automatically change influence in the baseline view.

A view publisher can name exclusions and cite report IDs.
Unavailable evidence is labeled unavailable. It does not silently remove an exclusion or restore the excluded identity.
Readers can inspect the policy. If they reject it, they can create an explicit local view change.
Version 1 contains no account-age oracle and no recursive voting system for declaring malicious identities.

## 6. Transfer and compromise

A transfer retires one key in favor of a fresh key. It needs a transfer event and an acceptance event.
A transfer to the issuer's own key is an invalid action. It retires no key and creates no transfer conflict.
The old key publishes `identity.transfer`. The new key publishes `identity.accept` as its only first event.

Acceptance names the exact transfer. The transfer names that new key. Neither event proves the holder's real-world identity.

A valid transfer is terminal for the old key. Its eligible ordinary history contains only strict causal ancestors of the transfer.
Ordinary events concurrent with or after the transfer remain visible but lose old-key authority.
A missing acceptance means retired, awaiting acceptance. It does not leave the old key open for new ordinary actions.
The new key can act after acceptance through its own predecessor graph.

Automatic continuity requires exactly one transfer destination and one matching acceptance history.
Two distinct transfer events freeze automatic continuity, even when they name the same destination.
Multiple first events at the proposed successor also freeze continuity. A successor cannot merge several old identities.
Cycles and a successor that already acted independently never establish continuity.

Continuity depends on the current known inventory. A later-discovered transfer or independent successor branch can withdraw previously inferred continuity.
The evaluator recomputes inherited authority, and the client discloses the change. Arrival dates never select which branch deserves continuity.
A later old-key transfer does not override an earlier one. It is evidence of conflicting transfer use.

These conservative rules permit denial of service by a stolen old key. Conflicting evidence prevents the evaluator from selecting an arbitrary successor.
An uncontested thief can transfer inherited influence to a fresh key. Two signatures prove control of keys, not legitimate possession.

An accepted transfer chain forms one continuity group. Its actor ID is the first key in that chain. Each signing key remains separately identifiable.
Inherited judgments, trust registers, author status authority, and configured starting weight move through that group.
The scorer counts the group once. It never counts old and new versions of the same opinion twice.

A new-key action follows retained old-key actions through its acceptance link.
Resolve scopes and targets through accepted continuity when building the trust graph. A report still names the exact subject key.
A group's starting allocation is the maximum allocation among its member keys, not their sum.
The client flags duplicate group entries and offers one explicit replacement entry. Late continuity discovery never doubles a duplicated allocation.

A compromise event can appear on any old-key branch, including after a transfer. It remains terminal and cannot be cleared.

Every valid compromise action blocks automatic continuity out of its key, even while pending and regardless of transfer order. Find all strict ancestors of the notice by following every `previous` link through the same key's admitted envelopes. If a predecessor is missing or blocked, the notice and cutoff are pending. Report the gap and apply no partial cutoff.

Once that history is complete, keep only the entries in `safe` that name those ancestors. Ignore every other entry, even if its envelope is unknown. The notice is effective even during group suspension. If it ignored any entry, report `safe_entries_ignored` and the ignored IDs in signed order. This notice retains only the kept events and their own ancestors. An empty result retains nothing. Intersect the retained sets of all resolved notices.

A pending compromise notice suspends that key's outgoing edges and judgment effects until its cutoff resolves.
Its stored judgments remain visible as suspended. A resolved cutoff recomputes their effects from retained history.

A compromise record disables automatic continuity out of that key, regardless of its order relative to a transfer.
A transfer after or concurrent with a compromise never restores inherited continuity. Those signed events remain visible. A compromise record does not revoke independently granted trust in the new key.
An old-key compromise cannot invalidate the successor's own publications or reveal its secrets. It can remove authority inherited through the old key.

Previously inherited authority is recomputed.
A native publication has uncertain status if an admitted status action relies on a transfer-and-acceptance path that is now contested.
Such a path needs matching signatures, even when freshness or unique-transfer rules later fail. An unrelated key cannot create it alone.
Uncertain status does not silently restore an older active value. It excludes the publication from ordinary ranking and exposes the disputed actions.

A new, independently trusted revision remains possible. Version 1 does not resolve contested status authority through timestamps or operator guesses. Historical signatures remain visible with the cutoff that excludes their authority.
A stolen key can name a dishonest frontier or erase useful authority. Cryptography cannot distinguish the legitimate holder from another key holder.

A resolved transfer or compromise cutoff excludes publications outside retained history. Their receipts are inert even if content is unavailable. The publication itself has eligibility `inactive` and status `unavailable`, whatever its own status actions say. Report `outside_retained_history` in every answer about an excluded publication or its conversions.
Keep available content readable. Other actors can still judge the same targets. Keep their judgments. The publication and its conversions have no score or layer.
Ignore the publication in the word and rafsi tests. A pair with only excluded claims cannot compete. Another retained claim of the pair can still qualify. An exclusion is neither a withdrawal nor a missing body. A pending cutoff alone does not establish exclusion.
Excluded judgments, trust actions, status actions, profiles, reports, account actions, and bridge actions have no effective value.
Compromise exclusions can make an open imported-status period uncertain under section 11.
Post-transfer actions outside the accepted transfer history have no effect under that section.

A successor independently adopts carried status. Former-period records outside its carry have no effect, including no uncertainty.
A view adopted by exact event ID remains usable despite its publisher's later cutoff. The reader chose that immutable policy directly.
Lifecycle control events remain evidence for cutoffs and conflicts even when they lie outside another retained frontier.

They require correct signatures and action syntax. Invalid lifecycle actions cannot retire a key.

After transfer, clients offer explicit migration of heeds and view allocations to the new key.
A migrated heed first clears the old-key register, then heeds the new key through a causally later event.
A view migration replaces the old root entry instead of adding a second allocation. Direct new-key references survive a later old-key continuity failure.
The retired key remains sensitive. A later holder can disrupt references that still rely on it.

Version 1 has no grace-period undo, quorum recovery, or precommitted recovery secret.
A user with a backup can restore the same key. A user without the key cannot sign a transfer.
Social endorsements can support a new key, but they never forge continuity with the lost key.

## 7. Structured definition content

### Definition payload

The following table lists the definition fields. Required fields have no default.
For an optional field, the last column gives its meaning when absent. Explicit empty values remain valid wherever their stated type permits them.

| Field | Type and meaning | Presence or default |
| --- | --- | --- |
| `word` | Object with `language: "jbo"` and NFC `spelling`. | Required. |
| `language` | Definition language with well-formed BCP 47 syntax, lowercase ASCII, and at most 63 bytes. No registry membership test applies. | Required. |
| `text` | Rich text, defined below. | Required. |
| `frame` | Null, or the place frame below. | `null`. |
| `operands` | Array of grammatical operands. | `[]`. |
| `glosses` | Array of gloss objects. | `[]`. |
| `notes` | Rich text. | `[]`. |
| `etymology` | Descriptive text and optional structured formation data. | `{"text":[],"formation":null,"compound":null}`. |
| `examples` | Array of example objects. | `[]`. |
| `classification` | Object with lexical kind and selmaho claims. | Required. |
| `labels` | Array of text labels, without automatic ranking effects. | `[]`. |
| `sources` | Array of source references. | `[]`, subject to source-rights requirements below. |
| `license` | License expression and attribution, or explicit unknown for imports. | Required. |
| `legacy` | Null, or the import provenance below. | `null` for native publications. Required for imports. |

A lexical kind is an author's classification, not a morphology admission rule.
The permitted labels are `gismu`, `cmavo`, `lujvo`, `fuhivla`, `cmevla`, `compound`, `letteral`, and `other`.
Experimental and obsolete status belongs in labels. Import mappings retain the original classification in legacy source fields.
A selmaho is a Lojban grammatical class. Preserve its spelling, including experimental markers.

An accented headword requires classification `cmevla`.
A `lujvo` can also contain accented name components in a `zei` chain.
For this exception, scan the spelling from left to right. White_Space, `.`, `?`, and `!` end a token.
At a comma, end the token if the token so far equals `zei`, ignoring ASCII case. Otherwise, skip that comma. No token contains a comma.
For example, `dján zei,blanu` and `dján ze,i,blanu` both have the tokens `dján`, `zei`, and `blanu`.
Ignore ASCII case in the rest of this rule too. At least one token must be `zei`, and `zéi` does not count.
A token is accented if it differs from its plain form. The plain form of each accented token must end in one of the consonants `bcdfgjklmnprstvxz`.
This bounded spelling rule does not establish a complete morphology parse. The client checks each marked component as a cmevla.
Other lexical kinds reject accented headwords. Classification remains an author claim, and the server does not run a morphology parser.

### Absent fields and compatibility

A field default is the meaning of an absent field. It does not add content to a signed record.
Readers accept both an omitted optional field and its explicit default value.
New writers omit optional fields whose interpreted values equal their defaults, unless another requirement needs explicit evidence.
No default changes the meaning of a present value. A wrong type or invalid present value remains an error.
In particular, `null` cannot replace an empty array or an object unless that field permits `null`.

Readers authenticate the original body before they interpret absent fields.
Stored bodies, exports, body hashes, byte counts, signatures, and event IDs always refer to the original canonical JSON.
Readers apply defaults only to a separate interpreted value. They never replace retained content with that value.
Two bodies with different field presence can have the same interpretation and different hashes.
That equivalence never merges publications, transfers endorsements, or changes their exact IDs.

Validation of references, uniqueness, and cross-field requirements uses the interpreted values.
For example, two type alternatives that differ only by omitted defaults are duplicates.
The rules never invent place declarations, source evidence, license consent, or algorithm parameters.
An absent frame remains unspecified. A present fixed frame with count zero still means zero places.
Each revision supplies a complete definition. An omitted field never inherits its parent's value.

Section 3 governs later changes to fields, defaults and validity.

The following defaults apply only within definition content. They do not apply inside `legacy` or other imported source evidence.
All fields absent from these tables remain required when their containing object exists.
Object field lists elsewhere in this section name permitted fields. These tables determine which fields can be omitted.
Removing a field from an object still must satisfy that object's other rules.

| Object | Optional fields and their defaults |
| --- | --- |
| Classification | `selmaho: []`. |
| Frame | `places: []`, `constraints: []`. `tail: null` only in fixed or context mode. |
| Place | `glosses: []`, `description: []`, `type_hints: []`, `defaults: []`, `constraints: []`, `derivation: []`. |
| Variadic tail | `description: []`, `type_hints: []`. |
| Gloss | `sense: null`. |
| Type hint | `note: []`. |
| Type alternative | `tags: []`, `abstractor: null`, `relation_arity: null`. At least one must supply information. |
| Place default | `condition: []`, `explanation: []`. |
| Derivation | `definition: null`, `explanation: []`. |
| Operand | `description: []`. |
| Operand cardinality | `maximum: null`. |
| Example | `translation: []`, `notes: []`. |
| Source reference | `url: null`, `event: null`, `locator: null`. |
| License | `url: null`, `attribution: ""`, subject to the contribution and source-rights rules below. |
| Etymology | `text: []`, `formation: null`, `compound: null`. |
| Formation | `algorithm: null`, `sources: []`, `weights_profile: null`, `generated: null`, `selected_score: null`, `selected_rank: null`, `selection_reason: []`, `candidates: []`, `conflicts: []`. |
| Formation source | `input: null`, `weight: null`, `notes: []`, `word_ipa: null`. |
| Formation algorithm | `implementation: null`. |
| Weight profile | `name: null`, `source: null`. |
| Formation candidate | `score: null`, `rank: null`. |
| Compound | `score: null`, `notes: []`. |
| Compound component | `definition: null`. |

A variadic frame still requires a non-null tail and enough explicit place declarations for its minimum.
A fixed frame still requires every place through its declared count.
Each place still requires its index. Each type hint still requires at least one nonempty alternative.
Arity modes and their counts remain explicit. A missing operand maximum means no finite upper bound, not zero.
Word objects, inline rich-text nodes, and algorithm parameters retain all their required fields.
An empty etymology object is valid. An empty formation object is invalid because its method is required.

The [frontend specification](frontend.md#5-add-a-definition) applies these rules to drafts, revisions, and publication.
The format still permits an explicit empty `text` value. The reference client requires definition text before publication.
The [implemented scope](implemented-scope.md#shared-core-and-records) states whether the implementation accepts omitted fields.

### Rich text

Rich text is an array of paragraphs. Each paragraph is an array of inline nodes.
Strings represent literal text. Positive integers represent numbered places. Objects represent the other inline types.
Each line below shows one permitted node shape:

```jsonl
"runs on "
2
{"operand":"bridi"}
{"code":"lo ka ce'u cadzu"}
{"word":{"language":"jbo","spelling":"bajra"},"label":"bajra"}
{"url":"https://example.org/source","label":"source"}
```

The example URL is illustrative. It is not a recommended source.
A string node preserves its Unicode content. An empty rich text value is `[]`.

A nonempty paragraph contains at least one node. String nodes must be nonempty. A literal number is a string, such as "2".
Inline booleans, nulls, fractional numbers, and arrays are invalid. Old text and place wrapper objects are not alternate encodings.
Raw HTML, executable code, embedded images, and automatic remote fetches are absent from version 1.

Outside a definition, rich text prohibits integer place references and operand nodes. A profile, reason, rafsi claim, or view has no implicit frame.
URLs use HTTPS. Clients show their destination and never execute URL text.
Literal mathematics and legacy TeX remain text or code. A future math extension cannot redefine place nodes.

Every integer node refers to the current definition's frame. It must name a declared place from 1 through 65,535.
Every `operand` node refers to a declared operand ID. It never counts as a predicate place.
Nested examples and foreign predicates use code or literal text. Version 1 does not infer their variable bindings.

Text, notes, frame constraints, place descriptions, place constraints, default conditions, default explanations, tail descriptions, type notes, and operand descriptions permit those nodes.
Etymology descriptions, formation notes, and derivation explanations prohibit them. Notes can use explicit nodes for the current frame. A quoted foreign `x_2` remains literal text.

The wire representation contains no escape convention beyond JSON. Clients never run compatibility normalization on definition text.
NFKC changes circled numerals, so it cannot preserve literal Unicode content.

### Place frames

A frame describes the numbered places of one relation.

```json
{
  "role":"predicate",
  "arity":{"mode":"fixed","count":3},
  "places":[
    {"index":1,"glosses":[],"description":[],"type_hints":[],"defaults":[],"constraints":[],"derivation":[]},
    {"index":2,"glosses":[],"description":[],"type_hints":[],"defaults":[],"constraints":[],"derivation":[]},
    {"index":3,"glosses":[],"description":[],"type_hints":[],"defaults":[],"constraints":[],"derivation":[]}
  ],
  "tail":null,
  "constraints":[]
}
```

`role` is `predicate` or `constructed-predicate`. The latter describes the relation formed by a grammatical construction.
A null frame means that the publication supplies no frame. It does not mean zero places.
Fixed arity declares every index from 1 through `count` exactly once. Count ranges from 0 through 256.

A context-dependent frame uses `{"mode":"context"}`. Its optional declared places make no completeness claim.
A variable frame uses `{"mode":"variadic","minimum":2}`. Its `tail` describes repeated places beyond the declared prefix.
A tail contains `from`, `description`, and `type_hints`. Its `from` equals one plus the prefix length.

Variable frames declare a contiguous prefix that includes at least the minimum number of places.
Place references in rich text still require explicit declarations, including illustrative places beyond the minimum.
A missing upper limit means no finite bound, not that clients must allocate an infinite array.
Frame fields are `role`, `arity`, `places`, `tail`, and `constraints`, with the absence rules above.

Frame constraints are rich-text descriptions of relationships between several places. Place constraints describe that place.
The interpreted places array has unique indices in ascending order.
For fixed and context modes, tail is null. For variadic mode, tail is required and minimum ranges from 0 through 256.

A context frame can have an empty or noncontiguous place list. Its declarations still need unique indices.
Arity objects have exactly one of three shapes: fixed with count, variadic with minimum, or context without another field.
Relation arity uses only that arity object, without a frame or tail. Its counts range from 0 through 65,535.

A frame contains at most 256 declarations. Place indices are positive integers no larger than 65,535.
A fixed frame uses contiguous indices. Other frames can represent uncertainty without guessing a fixed count.
The frame order follows indices. Text order never changes that order.

### Glosses, types, and defaults

A gloss has `language`, `text`, and nullable `sense` fields. Its language is independent of the definition language.
A place gloss belongs to its explicit place object. Array position never supplies a missing place index.
Imported glosses without indices remain unassigned legacy data. They never enter a guessed place object.

A place has at most one type hint object in its type_hints array. A tail follows that same limit.
A type hint states an author's expectation about a place. It does not enforce grammar or prove a formal type.
The `alternatives` array expresses alternatives. Within an alternative, its fields apply together.

```json
{
  "alternatives":[
    {"tags":["relation"],"abstractor":"ka","relation_arity":{"mode":"fixed","count":1}},
    {"tags":["number"],"abstractor":"ni","relation_arity":null}
  ],
  "note":[]
}
```

Each hint permits `alternatives` and `note`. Its required alternatives array has between 1 and 32 distinct objects after defaults apply.
Each alternative permits `tags`, `abstractor`, and `relation_arity`. Tags form a sorted, duplicate-free array with at most 32 entries.
At least one tag, abstractor, or relation-arity value must supply information. Empty alternatives are invalid.

Standard tags are `referent`, `agent`, `event`, `state`, `process`, `relation`, `proposition`, `number`, `text`, `set`, and `sequence`.
Version 1 still accepts the retired tags `entity`, `mass`, and `tuple` in signed bodies.
`entity` means `referent`. `tuple` means `sequence`.
`mass` is an opaque legacy annotation outside the current tag tree and has no current alias.
The aliases replace the earlier no-subtype rule for `entity` and `tuple` with their broadest current reading.

These meanings affect reading only. Validation, sorting, and uniqueness compare signed tag strings without alias substitution.
The same rule applies after defaults supply an interpreted alternative. Defaults still apply to the alternative's other fields before uniqueness is checked.
A retired tag beside its current equivalent stays valid, in one alternative or in distinct alternatives.
Their original signed spellings stay unchanged.

Readers preserve these tags. New authoring uses only current standard tags or custom HTTPS tags.

The current standard tags form a tree. `referent` is anything that a place can refer to, and every other current standard tag is narrower than it. `state` and `process` are narrower than `event`, because they are ways of viewing an event.
The tree and the plural rule below describe current tags only.

Every place takes a plural reference: one thing, several things, or some stuff. A tag describes what the place refers to, and it does not change with number. A collective reading comes from the predicate, not from a tag.
`agent` is a referent that carries out the action of the definition. `relation` is a property or relation itself, not its bearer. `proposition` is content that can be true or false.
`number` is a numerical value or a measured amount. The dimension of a measurement is a `relation`, and a system of units is a `referent`.
`text` is a linguistic expression itself, such as a quotation or a `sedu'u` abstraction. An object that holds words, such as a book or a sign, is a `referent`.
`set` is a set as an object in its own right, as `lo'i` forms it. `sequence` is an ordered collection whose order the filler supplies. An order that comes from the members or from another place does not make a sequence.
The tag tree does not merge signed type alternatives.
An alternative with its own abstractor or relation arity keeps that information, even beside a broader tag.
Validation accepts broader and narrower alternatives together when their interpreted objects are distinct.
`abstractor` names a suggested Lojban abstraction form, or null. It is one plain strict spelling of at most 64 UTF-8 bytes, without acute accents.
The standard abstractors are `nu`, `du'u`, `ka`, `ni`, `jei`, `li'i`, `si'o`, `su'u`, `mu'e`, `pu'u`, `za'i`, and `zu'o`; another plain spelling is allowed.
A relation arity describes the value in one place. It does not change the outer definition's place count.

Custom tags use an HTTPS URI. The client preserves unknown tags and does not fetch them automatically.
`relation_arity` supports `fixed`, `variadic`, or `context` with the same count meanings as a frame.
Absence of a type hint means unknown. A hint does not prohibit metaphor, coercion, or a competing interpretation.

A default has the following shape:

```json
{
  "kind":"conventional",
  "value":{"format":"lojban","text":"li pa"},
  "condition":[],
  "explanation":[]
}
```

`kind` is `conventional` or `suggested`. `value.format` is `lojban` or `prose`.
A prose value also contains `language`. An empty condition states no additional condition.
A default describes a proposed interpretation or fill. Version 1 does not execute conditions or substitute omitted arguments.

A missing default does not mean `zo'e`, `zi'o`, an empty value, or a universal quantifier.
Several defaults can describe different contexts. The client exposes their conditions instead of selecting one silently.
Cross-place constraints are rich text. They are attributed descriptions, not an executable constraint language.

Units and standards remain separate place roles or descriptions. Version 1 does not infer conversions from an English unit name.

A derivation item records a component word, nullable exact definition ID, source place index, and explanatory rich text.
A word-only reference is unresolved evidence. It never asserts a formal identity between places from every definition of that word.

### Etymology and formation evidence

Etymology permits `text`, `formation`, and `compound`. Text is rich text without place or operand references.
Both structured fields can be null. Free text remains available when structured evidence exists.
These fields record attributed formation claims, not automatic proof of historical construction.
A lexical classification never implies that a generation algorithm produced the word.

The formation object requires method.
It also permits algorithm, sources, weights_profile, generated, selected_score, selected_rank, selection_reason, candidates, and conflicts, with the defaults above.
Method is algorithmic, non-algorithmic, or unknown. Non-algorithmic requires a null algorithm. These claims can describe roots, borrowings, or names.

Sources is an ordered array with at most 64 entries. Each entry permits language, word, input, weight, notes, and word_ipa.

Language is a definition-language tag. Word preserves the original source spelling. Input is the exact algorithm input, or null when unknown.
Weight is a nonnegative rational under section 8, or null when historical evidence supplies none. Notes is rich text.

`word_ipa` is the whole-word pronunciation in IPA, with stress where known. It is a nonempty string or null.
An omitted or null `word_ipa` means unknown. Older records keep that meaning and never acquire a guessed pronunciation.

The scoring input and `word_ipa` stay independent in signed records.
An author can keep known scoring input without a pronunciation.
The pronunciation stays in the signed body when supplied. It does not replace `input` or affect the generation score.

`stem` and `ipa` are not signed source fields. The version 1 unknown-field rule rejects them, including null and empty values.

An input contains exactly format and text. Format is `lojbanized` or `ipa`, and text is nonempty.
IPA input requires a versioned conversion rule before a letter-based generator can use it.
Repeated languages represent multiple source words. A new run must specify how it aggregates their contributions.

Algorithm is null or an object containing id, version, implementation, and parameters.
Id is an HTTPS identifier. Version is a nonempty string. Implementation is a nullable source reference.
Parameters contains exactly weighting, matching, transliteration, candidates, and aggregation, each a nonempty versioned rule identifier.
The first four reference rules are `normalize-positive-sum-v1`, `cll-letter-match-v1`, `literal-lojbanized-v1`, and `cll-gismu-forms-v1`.

Aggregation uses `maximum-per-language-v1`. Alternative rows for one language share a weight and contribute its largest normalized recognition score.
Normalize weights over distinct languages, not source rows. Adding another synonym never creates another language allocation.
Different non-null weights for one language make the formation claim inconsistent. The body remains valid, but the client never labels that run reproducible.

A run with unresolved parameters remains descriptive historical evidence. The frontend never labels it reproducible.
Weights_profile is null or an object permitting name and source. Name is a nonempty string or null. Source is a nullable source reference.

Resolved row weights remain authoritative for the recorded run. A profile name never substitutes for the actual weights or normalization rule.

Generated is null or the exact candidate spelling evaluated by the recorded run. It can differ from the current headword after manual editing.
Selected_score is null or a nonnegative calculated rational. Numerator and denominator are canonical unsigned decimal strings, each at most 4,096 digits.
The fraction uses lowest terms and a positive denominator. Zero is numerator "0" and denominator "1".

This representation preserves results such as 3/7 without inventing a finite decimal approximation.
Selected_rank is null or a positive safe integer. It equals one plus the number of candidates with strictly greater scores.
Equal scores share a rank. An incomplete search has null selected_rank rather than a claimed global rank.

Selection_reason is rich text. Rank and score never require the author to choose a top-scoring form.
Missing historical weights, inputs, scores, or ranks remain unknown. Importers never substitute dictionary voting scores.

Candidates contains at most 32 considered alternatives, each with form, score, and rank. Score and rank follow the selected-result types.
Conflicts contains acknowledged objects with word, rule, and snapshot. Word is a word ID. Snapshot is the author's inventory digest.

Rule is identical, final-vowel, or similar-consonant. These records identify known acknowledgments, not proof of complete global coverage.
A source inconsistency or a calculated mismatch produces a visible diagnostic. It does not make otherwise well-formed historical evidence invalid.

The compound object requires components, morphology, and scoring. It also permits score and notes, with the defaults above.
Components is an ordered array of 2 through 64 objects. Each contains word, definition, and rafsi.
Word is a word object. Definition is a nullable exact definition event ID.
Rafsi is the selected nonempty component spelling. It excludes joining characters, whether the algorithm or the author selects them.
This rafsi is source evidence. A reader accepts any nonempty string here, because the rules for a strict spelling and for a rafsi assignment do not apply.

Morphology and scoring are objects with exactly id and version. Id is an HTTPS identifier, and version is nonempty.
Score is null or a safe integer. Notes is rich text. This metadata does not itself assign or endorse any rafsi.

The definition's `word.spelling` preserves its exact compound spelling, including optional hyphens.
The morphology identifier and version determine which joins that spelling permits.
A client must use that spelling when it recovers joins and calculates the recorded construction score.
It must not reconstruct the spelling from component rafsi with a default joining algorithm, because that can remove the author's optional hyphens.
An optional hyphen or a worse construction score never invalidates otherwise well-formed compound metadata.
The [frontend specification](frontend.md#step-3a-lujvo-builder) defines author controls and the distinction between parser acceptance and default construction.

The author can record both structured formation fields when that reflects the word's history. Neither field overrides its classification.

A compact illustrative etymology follows. It does not claim actual historical inputs for a named word.

```json
{
  "text":[["The author chose this form for easier pronunciation."]],
  "formation":{
    "method":"unknown","algorithm":null,
    "sources":[{"language":"en","word":"write","input":{"format":"lojbanized","text":"rait"},"weight":null,"notes":[]}],
    "weights_profile":null,"generated":null,"selected_score":null,"selected_rank":null,
    "selection_reason":[["The historical score is unknown."]],"candidates":[],"conflicts":[]
  },
  "compound":null
}
```

### Grammatical operands

An operand has `id`, `category`, `description`, and `cardinality`.
Its ID matches `[a-z][a-z0-9_-]{0,31}`. Its category is a descriptive string such as `bridi`, `selbri`, `sumti`, or `number`.
Cardinality requires `minimum` and permits nullable `maximum`. Both finite values are integers from 0 through 65,535.

A finite maximum cannot be smaller than the minimum. Operand IDs are unique within the definition.
Cardinality describes the construction, not outer predicate arity.
A `ka` entry can declare a bridi operand and a constructed-predicate frame separately.
A `se` entry can describe a transformation without inventing places belonging to `se` itself.

Version 1 has no executable grammar plugin. The place-conversion rule below is its only computed grammatical transformation.
Other detailed transformations remain descriptive notes without executable semantics.

### Remaining body fields

`classification` contains `kind`, as a standard lexical label, and `selmaho`, as an array of strings.
`labels` contains at most 32 strings, each at most 80 Unicode scalar values.
An example contains `language`, `text`, `translation`, and `notes`. Its text is a literal string.
Its translation and notes use rich text without outer-place or operand nodes. Example variables remain literal.

A source reference contains `label`, nullable HTTPS `url`, nullable `event`, and nullable `locator`.
Its locator is a textual source position. Source references do not fetch content automatically or grant authority.
A derivation item contains `word`, nullable `definition`, positive `place`, and rich-text `explanation`. Its word field is a word object, not a word ID. Its place index belongs to that source word, not the current frame.

Both frame and place `constraints` fields are arrays of rich-text values.
When present, `glosses`, `type_hints`, `defaults`, and `derivation` are arrays. Their absence means an empty array under the rules above.

`license` contains `expression`, nullable `url`, and `attribution` text.
A license value records a rights claim. Signature acceptance does not establish that claim's legal validity.

The reference client fills new native definitions with `expression: "CC0-1.0"` and `url: "https://creativecommons.org/publicdomain/zero/1.0/"`.
Its interpreted `license.attribution` is an empty string, so a new writer omits that field. The signed header's `issuer` identifies the contributor.
The full editor does not expose another author attribution input.
These are client defaults, not additional schema validity rules. Imported attribution follows the separate rules below.
In the reference client, new submissions of contributor text (definitions, revisions, rafsi rationales, profiles, and report explanations) use CC0 1.0.
In the reference client, publishing is explicit agreement to these terms, and the form shows the linked notice before signing without a separate checkbox.
A record without a `license` field does not state its rights.
The [frontend specification](frontend.md#5-add-a-definition) defines the publication flow and notice.
The software license (`AGPL-3.0-only`) is separate from submitted and imported content rights.

The operator may apply the Lensisku notice only to a capture whose `source` is exactly `https://lensisku.lojban.org`. Reject the option for any other source.
The choice covers every definition in the capture and all its text fields, including notes, glosses, and etymology.
With that choice, each new imported definition uses `expression: "LicenseRef-Lensisku-Public-Domain"`.
Its `url` is `https://github.com/lojban/lensisku/blob/d5a12821ed1e8c24ede711b63625b0782d2f6ae8/frontend/src/locales/en.json#L362`.
This expression records the source public-domain claim. It does not mean that Lensisku selected CC0.
The importer keeps original author attribution in `license.attribution`, for example `Lensisku source author: USER`.
If the source author is unknown, it records `Lensisku source author unknown`.
Original author names and numeric account evidence remain in `legacy.attribution`.
The rights source reference uses this exact statement as its `label`:

> All content is public domain. By submitting content, you agree to place it in the public domain to the fullest extent allowed by local law.

That reference uses the pinned URL above and `locator: "footer.publicDomainNotice"`. Its `event` is null after defaults. New definition writers omit `event` here.
Retain the statement and pinned source evidence in the import archive.
The importer reports what the source says. This does not prove historical consent.
Rafsi claims and comments make no rights statement. Separate works need their own evidence.
By default new imports use `expression: "unknown"` with a null URL and no notice. Retain available source evidence. Reuse preserves the signed rights.

A native revision uses the same CC0 fields for the contributor's own contribution.
The reference client also leaves its interpreted `license.attribution` empty and omits that field from the new body.
Its parent link retains the imported publication, including the original author attribution and numeric account evidence.
Cite the exact imported publication in `sources` by event ID. Verify its envelope and body.
Copy the notice once only from an imported definition whose `legacy.source` is exactly `https://lensisku.lojban.org`.
Require `lensisku-list-fidelity-v3` or `lensisku-sql-fidelity-v3`, the expression and URL above, and exactly one matching rights reference in that body.
A reference counts as the notice only when all four fields match after defaults. Keep every other reference as an ordinary citation, even if it shares a field with the notice.
The reference client sets the notice from the authenticated parent. If the parent does not qualify, leave the source rights unknown and omit exact notice references.
The contributor releases only their own text under CC0 1.0.
Prototype fixtures declare their own rights and do not establish rights for real source content.

### Example of a structured definition

This example is new illustrative wording. It is not a claim that a historical author supplied these annotations.
This complete body omits unused optional fields. Pretty-printed examples become canonical JSON before signing.

```json
{
  "word":{"language":"jbo","spelling":"banli"},
  "language":"en",
  "text":[[1," is great in property ",2," by standard ",3,"."]],
  "frame":{
    "role":"predicate",
    "arity":{"mode":"fixed","count":3},
    "places":[
      {"index":1},
      {"index":2,"glosses":[{"language":"en","text":"property"}],
       "type_hints":[{"alternatives":[{"tags":["relation"],"abstractor":"ka","relation_arity":{"mode":"fixed","count":1}}]}]},
      {"index":3}
    ]
  },
  "glosses":[{"language":"en","text":"great","sense":"in a property"}],
  "classification":{"kind":"gismu"},
  "license":{"expression":"CC0-1.0","url":"https://creativecommons.org/publicdomain/zero/1.0/"}
}
```

### Virtual place conversions

A virtual definition is computed content with an independent judgment target.
It has no publication event, stored definition body, signer, signature, or independently controlled status.
The shared core implements `place-conversion-v1` in Rust and WebAssembly. Its native and WebAssembly builds must produce the same content and ID.
A client authenticates the exact base publication before it computes the content itself. A home server's previews are trusted answers, as the [trust boundaries](frontend.md#trust-boundaries) state.

A virtual descriptor contains exactly `base`, `conversion`, and `rule`:

```json
{
  "base":"jve1:<64 hex digits>",
  "conversion":"te",
  "rule":"place-conversion-v1"
}
```

Base names one exact `definition.publish` event. It cannot name a virtual definition, word, rafsi pair, or mutable latest revision.
Virtual IDs cannot serve as own predecessors, definition parents, or exact source-publication references.
Conversion is `se`, `te`, `ve`, or `xe`. Rule is exactly `place-conversion-v1`.
The virtual ID hashes the canonical descriptor with the domain prefix in section 3.
The descriptor has no snapshot, display spelling, author, selected view, or judgment fields. Those fields never affect its ID.
A different base event, conversion, or future rule version produces a different target.
Different descriptors with the same digest cause a hard integrity failure. Quarantine both rather than choose one.

This hashing vector uses the canonical descriptor bytes below, without a trailing LF:

```json
{"base":"jve1:0000000000000000000000000000000000000000000000000000000000000000","conversion":"te","rule":"place-conversion-v1"}
```

The domain prefix includes its single LF. The resulting ID is:

```text
jvv1:621af66a8812cbb27dcdeb5bf42f35b6f9ee9aca6a46a9e04775ad70971c2756
```

This vector establishes hashing only. It does not assert that the zero-filled base ID names an available or valid publication.

An example judgment action has this shape:

```json
{
  "kind":"judgment.set",
  "target":"jvv1:<derived 64 hex digits>",
  "value":"bless",
  "virtual":{
    "base":"jve1:<64 hex digits>",
    "conversion":"te",
    "rule":"place-conversion-v1"
  }
}
```

The action's issuer signs that judgment. It does not sign a new definition or claim authorship of the base content.
Normal causal replacement, continuity, conflict, compromise, and suspension rules apply to these judgments.
Version 1 supplies no separate endorsement action. A blessing is the ordinary `judgment.set` value `bless`.

#### Conversion rule

Apply section 7's defaults to a separate interpreted copy of the authenticated base body.
The converted content contains exactly `word`, `language`, `text`, `frame`, `operands`, `glosses`, and `notes`.
Language is the base definition language. Word contains `language: "jbo"` and the conversion followed by one space and the exact base spelling.
The base spelling already uses NFC. A display alias never replaces this canonical word.
The canonical converted spelling must satisfy section 3's word rules, including the 256-byte limit.
If the added conversion exceeds that limit, version 1 supplies no valid virtual candidate for that form. The base remains readable.
This deterministic limit failure is an invalid target, distinct from missing content or unavailable calculation resources.
Text, frame, operands, and notes start from the base's interpreted values. Glosses follow the place rule below.
This derived object is not a valid publication body or an additional stored body object.

Let `k` equal 2 for `se`, 3 for `te`, 4 for `ve`, and 5 for `xe`.
The permutation exchanges indices 1 and `k`, and preserves every other index.
Apply it once to each place's `index`, then sort the complete place objects by their new indices.
Move every place field with its object, including descriptions, glosses, type hints, defaults, constraints, and derivation.

Apply the same permutation to every integer rich-text node that names the current outer frame.
These nodes occur in text, notes, frame constraints, place descriptions, place constraints, default conditions, and default explanations.
They also occur in tail descriptions, type notes, and operand descriptions.
Evaluate each output from the original input. Never apply the permutation twice to an already transformed value.

Other integers remain unchanged. This includes relation arities, operand cardinalities, and each derivation item's source `place`.
Preserve source words, exact source events, operand IDs, and derivation explanations.
Literal strings, code, link labels, examples, and foreign variables remain unchanged. The rule never guesses their place bindings.
Retain formation, classification, examples, labels, sources, rights, legacy data, and the base's top-level glosses as base evidence only.
They describe the base publication and do not assert a new lexical class, formation, provenance, or signature for the converted word.

The converted top-level glosses are exactly the original base place `k` glosses, with their languages and sense qualifiers.
An empty place gloss list stays empty. The rule never substitutes the base top-level glosses or generates text.
The moved base place 1 retains its own place glosses.

An illustrative `vecnu` frame declares seller, goods, buyer, and price at indices 1 through 4.
Its `te` conversion maps those indices to 3, 2, 1, and 4.
Base text `[1," sells ",2," to ",3," for ",4]` becomes `[3," sells ",2," to ",1," for ",4]`.
Its top-level glosses come from the buyer place. This example supplies no source definition or new annotations.

Only a `predicate` frame permits this conversion:

- A fixed frame permits it when `count` reaches `k`. Preserve the count.
- A variadic frame requires explicit places 1 and `k` in its prefix, with `k <= minimum`. Preserve `minimum` and `tail.from`.
- A context frame permits it only when places 1 and `k` both have explicit declarations. Preserve the mode and all gaps.
- A null or `constructed-predicate` frame permits no automatic conversion.

Permute outer-frame nodes within variadic tail metadata. The repeated tail otherwise remains unchanged.
Permitted variadic conversions exchange required places only. Required places never become illustrative, and illustrative places never become required.
For `minimum: 1` with prefix places 1 and 2, `se` produces no candidate because base place 2 is illustrative.
With `minimum: 2` and that same prefix, `se` is permitted and the minimum stays 2.
No rule creates a declaration, extends an arity, materializes a repeated-tail place, or treats a null frame as zero places.
For example, `xe` of a three-place fixed frame supplies no virtual definition.
The descriptor can be hashed before resolution, but an unsupported conversion never becomes an eligible candidate.

#### Identity, eligibility, and authorship

Spelling recognition uses the morphology profile and retained rafsi evidence described in the [frontend specification](frontend.md#place-conversions).
It places one leading conversion of one recognized brivla. A single cmavo with a predicate frame is a base like a brivla. Automatic recognition excludes conversion chains, arbitrary phrases, and a `zei` compound that contains the conversion.
This recognition governs aliases and page placement. It does not change the descriptor hash or the shared core's numeric frame transformation.
The core computes from the authenticated predicate frame without invoking an external parser or guessing a rafsi assignment.
An experimental base with an explicit predicate frame can therefore use its exact descriptor even when automatic spelling recognition is unavailable.
Virtual candidates appear only on matching converted-word pages and search results. Base-word pages can link to those pages.
Generate at most four virtual descriptors per exact base event. Ordinary result, package, and work limits also bound derived candidates.

`te vecnu` and an established `tervecnu` analysis expose the same exact virtual IDs.
They share judgments, reviewer counts, and scores. No stored alias event or conversion link in a lujvo publication is required.
An ordinary native or imported definition of either spelling retains its own publication target and meaning.
Morphology establishes a spelling analysis. It never proves semantic equivalence with an independently written definition.

If a short rafsi names several bases, preserve a separate group for each established base word and conversion.
Each exact base event yields its own virtual ID. Display the base evidence and require an explicit choice where the analysis remains unresolved.
Never combine those groups, guess one base, or merge their judgments because their surface spellings match.

A virtual is eligible only when its exact base is eligible in the selected snapshot and view, and its conversion is computable.
Imported bases require the ordinary import-selection and account-status rules. Native bases retain the ordinary native-publication rules.
A missing selection, unavailable body, uncertain authority, or unresolved status remains unavailable. It stays out of the starting order.
A known invalid body or unsupported permutation supplies no eligible virtual content.
Withholding base content also withholds the derived content. A cached converted copy cannot bypass the retention decision.

The following table maps base state to the virtual candidate's state in the same snapshot and view.
Active and deprecated rows require an authenticated, selected base and a computable conversion.
Missing content, an absent selection, or unresolved authority makes the virtual unavailable, even when the base status names active or deprecated.
The response retains every applicable reason.

| Base state | Virtual `Score.status` | Layer membership | `VirtualStatus.eligibility` | Package `search_status` |
| --- | --- | --- | --- | --- |
| Active | `active` | Ordinary active layers in the converted context | `eligible` | `active` |
| Deprecated | `deprecated` | Retired layers after every active candidate in that context | `inactive` | `retired` |
| Conflicted | `unavailable` | None | `unavailable` | `ineligible` |
| Uncertain or unresolved | `unavailable` | None | `unavailable` | `ineligible` |
| Unavailable | `unavailable` | None | `unavailable` | `ineligible` |
| Missing body | `unavailable` | None | `unavailable` | `ineligible` |
| Not selected | `unavailable` | None | `unavailable` | `ineligible` |

For a base outside retained history, use the unavailable row of the table above. Report `outside_retained_history` on exact lookup and return `score: null`.

`eligible` means that the virtual can participate in active ranking and search.
`inactive` means that a readable, computable virtual has a known deprecated base. It remains readable through retired results and exact links.
`unavailable` means that the evidence cannot establish an active or known deprecated candidate under these rules.
A conflicted base therefore keeps its explicit conflict reason but supplies no virtual score or layer.
Unavailable scores have no numerical values. Direct lookups return `score: null`.
Word responses list unavailable virtuals only within their base-selection scope. They do not enumerate virtuals of unselected imports in `unavailable_scores`.
The package value above describes ordering eligibility. A missing projection produces no row, rather than a fabricated ineligible projection.

Retiring or retracting a base uses its ordinary native or imported deprecation control.
Deprecating the exact base deactivates judgments on all its virtuals. Their signed judgment records remain stored.
For a known deprecated virtual, support, opposition, and net are exactly `[0,0]`, and `direct_reviewers` counts zero effective reviewers.
Historical judgments remain inspectable as inactive history. They supply no score, effective reviewer, or comparison coefficient while deactivated.
Deprecated virtuals stay out of the starting order.

Restoration resolves the retained judgment registers normally, including judgments signed during deactivation. It never copies judgments from another target.
Restoring that base reactivates those same judgments when eligibility and computability also return.
A revision creates new virtual IDs and inherits no judgments, including the base author's judgments or blessings of the earlier virtual.
The old virtual remains bound to the old base. A reader shows a newer-base notice and a separate link when a known revision exists.
It never silently changes that target, content, or pending signature to the newer revision.

A virtual starts with zero author weight and no implicit blessing. The base's judgments supply no virtual score or reviewer count.
Attribution says that the content derives from the named source author and links to the exact base event.
For imports, preserve the distinction between source author and importer. Neither becomes the virtual's signer.
The reader must never claim that the source author signed or approved the converted text.
Any actor, including the base author, can explicitly judge the exact virtual target under ordinary rules.

Shuns, local blocks, and view exclusions remove the affected actor's influence and routes under section 8.
They do not automatically erase derived content or remove other reviewers' judgments because the base names that actor.
Separate base eligibility, lifecycle authority, and content-retention rules still apply.
The public and personal views use these same unsigned-candidate rules. Neither invents an author contribution.

## 8. Editorial trust and ranking

### Views and starting influence

The reference view uses a fixed own allowance and a separate outward allowance.
It never assigns influence merely because a key exists, submits many definitions, or claims an old creation date.
The public view publisher chooses starting identities and allocations. A personal view can choose different roots or private overrides.

A `view.publish` body contains these fields:

| Field | Meaning |
| --- | --- |
| `name` | Human-readable name, at most 80 Unicode scalar values. |
| `description` | Rich text. |
| `roots` | Sorted objects containing `identity` and nonnegative rational `q`. |
| `rafsi_threshold` | Positive rational automatic-assignment threshold. Reference value `1/1`. |
| `H` | Rational outward multiplier. Reference value `3/1`. |
| `alpha` | Rational onward fraction. Reference value `1/2`. |
| `excluded` | Sorted objects containing `identity` and `evidence`, an array of event IDs. |
| `calculation` | `simple-routes-bounds-v1`, `simple-routes-shun-v1`, or `simple-routes-shun-f64-v1`. |
| `work` | Positive integer expansion budget. Reference value 1,000,000. |
| `import_sets` | Sorted objects containing `source`, `importer`, and `selection`. |
| `account_witnesses` | Sorted identity keys trusted for external-account observations, without duplicates. |
| `account_authority` | Boolean enabling source-author controls on imported definitions. The reference view uses true. |
| `notes` | Rich text. |

A rational is `{"numerator":n,"denominator":d}` in lowest terms, with positive denominator.
The numerator and denominator are each at most 1,000,000,000. `0 <= H <= 100` and `0 <= alpha <= 9/10`.
There are at most 10,000 roots. Zero allocations remain permitted but supply no starting influence.
The 256 KiB body limit is the real ceiling for roots and exclusions together: one root is about 123 canonical bytes and one exclusion without evidence about 101, so a view body holds about 2,000 entries in total, fewer than the array limits.

The work budget ranges from 1 through 10,000,000. Resource failures produce unavailable scores, never invented completed results.
Roots and exclusions sort by identity, without duplicates. Evidence IDs sort lexicographically, without duplicates.
Each import entry pins a source namespace, importer identity, and import-selection hash. Sort entries by those fields, without duplicates.

If the view is unavailable, import selection is undecided. Otherwise, for each import consider entries for its signing key and, when known, its source. Apply the first matching rule.
1. If the source is known and a selection lists the event ID, selection is confirmed, subject to section 11.
2. If a selection is unavailable or lists the ID without a known source, selection is undecided.
3. Otherwise the import is outside the view (`not_selected`).
The selection is a canonical sorted JSON array of unique publication event IDs. Its ID hashes its canonical bytes with SHA-256.
Each selection is at most 16 MiB. Larger selections use several entries with distinct hashes.

A selection can span source snapshots and extraction versions. Each publication retains its own original provenance.
Selections are unsigned artifacts. A chosen signed view authenticates their selection through their hashes.
An unavailable selection cannot confirm a match. Section 5 specifies its effect on the definition gate.

The importer matches the publication's signing key directly, without succession aliases. Selection entries grant no editorial endorsements.
Each root appears once before continuity resolution. No automatic normalization follows root additions, exclusions, or unused heeds.

The reference public view starts with explicitly selected community participants at `q=1` each.
The launch operator supplies and publishes that roster. This specification does not appoint particular people or organizations.
Adding a participant creates new influence. It is a visible policy action, not a free consequence of account registration.

Organizations can use ordinary keys and ordinary blessings. Official definitions receive no infinite score or protocol privilege.

Public view adoption is outside event validity. A client never adopts a view merely because someone publishes it.
A view update is a new publication with parent links. Its changed allocations remain inspectable and reversible by choosing another view.
Private roots, scopes, weights, and exclusions form an unsigned local overlay. The client includes its digest in result metadata.

Overlay version 1 has exactly `version`, `base_view`, `root_changes`, `trust`, `blocked`, and `work`.
Overlay version 2 has those fields plus required `public_shun_issuer`.
That field is one valid `ed25519:` identity key or null. Missing, malformed, or unknown fields make the overlay invalid.
Base view is the public view event ID. Work is null or a permitted replacement expansion budget.
Each root change has `identity` and `q`, where null removes that root and a rational replaces its allocation.
Each private trust rule has `issuer`, `subject`, `scope`, `value`, and nullable rational `weight`.

Values are `heed`, `shun`, and `clear`.
A private exact-scope rule replaces the corresponding public rule before specificity resolution for edges and route refusals.
It does not change the separate public-shun blocks that version 2 derives below.
A clear removes the exact public rule and permits broader fallback. A weight is permitted only with heed and must be positive.
Unweighted effective heeds receive relative weight 1. Conflicting retained private heed weights block that edge until the user resolves them.

Blocked entries contain `identity` and `scope`. Their local reason text is stored separately and has no scoring effect.
Arrays sort by their canonical object bytes and contain no duplicate register keys. The overlay digest hashes the canonical complete object.
The digest includes the version and, for version 2, the issuer field.
A null overlay uses the digest of canonical JSON null. Private preferences never become signed records through ordinary synchronization.

`public_shun_issuer` is an unsigned local preference. It proves no control of the named key and grants no public authority.
A custom client can select any issuer for its own local calculation.
The reference frontend supplies the current session identity, or null for an anonymous session, when it builds a personal calculation.
Saved private preferences remain version 1. The frontend builds version 2 for calculation and saves no derived blocks or selected issuer there.
Site calculations use a null overlay. Version 1 keeps its existing interpretation.

### Scope and shuns

A scope contains exactly `kind`, `word`, and `language`.
Version 1 does not scope trust by free-form vocabulary labels or infer dialect equivalence. Distinct views can make different editorial choices.
`kind` is `definition`, `rafsi`, or `*`. Word is a word ID or `*`. Language is `*` or a tag that satisfies the language rule in section 5.
A rafsi context has no definition language, so it matches only `language: "*"`.

The comparison context uses the target definition's word and language, or the rafsi pair's word with no definition language. Every route edge must match that same context.
For a virtual definition, use the word ID of its canonical converted spelling and its exact base definition's language.
For example, all spelling aliases of `te vecnu` use `wordId("te vecnu")` as their word context.
Neither the base word nor an SE-rafsi spelling replaces that context. An alias page cannot change a virtual's score.
Stored definitions keep their own word contexts. Comparing them with a virtual on an alias page can require different context graphs.

Resolve each exact trust register before comparing scopes. Discard `clear` values.
A scope is narrower when its matching contexts form a strict subset of another scope's contexts.
Keep only matching scopes without a narrower matching scope for that same issuer and subject.
If every retained value is `heed`, an edge exists. Any shun or conflict blocks that issuer's edge.

Incomparable scopes can therefore conflict. A narrow clear falls back to a broader heed, but a narrow shun blocks it.

A public shun prevents its issuer's direct edge in all three profiles.
The `simple-routes-bounds-v1` profile applies no further route refusal.
It stores no route-refusal relation and ignores that data when grouping calculations or comparing candidates.
The `simple-routes-shun-v1` and `simple-routes-shun-f64-v1` profiles also prevent entry to a target that any earlier actor on that route effectively shuns.
Resolve scope specificity and identity continuity before constructing these refusals.
Any retained value set that contains `shun` creates a refusal, including a conflict that contains `shun`.
A conflict without `shun`, a clear alone, and missing trust create no refusal.
Self-shuns create no refusal.

A refused entry gives the target no judgment weight or onward mass from that route.
Independent routes, credit from other permitted routes, and the target's own starting allocation remain eligible.
For `R -> A -> B -> C`, an effective `A shuns C` rejects entry to C under `simple-routes-shun-v1`.
An independent `X -> C` route remains eligible when X does not shun C.
The refusal never redistributes the rejected share.

A reader's local shun removes the target and all routes through it in that reader's view.
A view exclusion has that same graph effect within the named view.

A block naming any key in a continuity group blocks the whole group. Its own q becomes zero as well as its incident routes. Neither action reverses curses into blessings.
The reference frontend also treats its current user's effective public shuns as local blocks in that user's personal view.
This personal behavior does not impose a veto on the public view.

For a version 2 overlay with a non-null issuer, derive those blocks from authenticated public trust rules in the same snapshot.
Resolve the issuer and subjects through accepted continuity before grouping rules.
Use the matching scopes, narrowest scopes, clear fallback, conflict values, and self-shun rule defined above.
Any retained value set containing shun creates a personal block, including a conflict containing shun.
A conflict without shun creates none. A narrower public heed overrides a broader public shun in its matching context.

Resolve this public source before private trust replacement. Private heeds, clears, and trust shuns neither remove nor create these public blocks.
While the public source stands, a private heed cannot restore influence through that actor in the personal calculation.
A public clear or a narrower public heed can remove that source in the relevant context.
An explicit private block remains separate and survives a public clear.
Add both block sources before final graph filtering under every signed public calculation profile.

Only records in the named authenticated snapshot affect these public blocks.
Undelivered or unindexed public actions remain pending until a later snapshot includes them and the client recalculates.
A receipt alone does not prove that the calculation includes a newly signed public action.
Unavailable issuer history makes the personal calculation unavailable. It does not produce an empty successful block result.

Version 2 reviewer details can include optional `public_shun_block` and `private_block` fields.
Each is absent or the literal true. Absence supplies no such reason.
The first names a block derived from `public_shun_issuer`. The second names a matching explicit `overlay.blocked` entry.
Resolve both reasons against the exact comparison context and continuity group. Both can apply to the same reviewer.
Neither reason represents a view exclusion or a suspension. Keep the existing generic `blocked` field.
These reasons add no reviewers without judgments and preserve the existing response bounds.
Version 1 and site reviewer response shapes remain unchanged.

Build each positive outgoing row before applying view exclusions and local blocks. Divide it equally among its resolved heeds.
Private weights can replace equal weights. Let s be their positive sum.
If s exceeds one, divide each weight by s. Otherwise retain the weights without scaling them upward.
The float profile instead uses the [rational-first procedure](#approximate-shun-calculation).

This permits a private row to leave part of its allowance unused. Default weight one gives equal shares across ordinary heeds.
Then zero blocked destinations without redistributing their shares. Self edges are absent.
Resolve subject keys through continuity before register grouping. This makes old-key and successor-key opinions refer to the same resolved subject.

Merge duplicate destinations before normalizing a row. Recompute these groups if later evidence changes continuity.
Changing one's own heed list can change the original split. A downstream block never enlarges surviving route shares.

### Mathematical target

Let `q_i` be actor i's configured starting allowance. Let `p_uv` be the resolved outgoing share from u to v.
A simple route never visits an actor twice. Continuity groups count as actors for this rule.
The contribution along route `(r,v1,...,vk)` is:

```text
H * q_r * alpha^(k-1) * p[r,v1] * ... * p[v(k-1),vk]
```

An actor's weight equals its own `q` plus all permitted simple-route contributions that end there.
Under either shun profile, each entry must also pass every earlier actor's effective shuns.
Under `simple-routes-bounds-v1`, every simple route in the positive graph remains permitted.
An actor retains every received contribution for its judgments and forwards the alpha fraction onward.
Its own outward pool is `H*q`, independent of its own judgment allowance.
Changing only its outgoing heeds cannot increase its own weight. No route can return through proxies and pay it again.

The total weight is bounded by `Q * (1 + H/(1-alpha))`, where Q is the retained sum of starting allocations.
At H=3 and alpha=1/2, that bound is 7Q. One root and aligned delegates can approach seven units together.
This is intentional delegated influence. It is not seven independent reviewers or evidence against coordinated endorsements.

Unused shares disappear. There is no final normalization by used influence.

The scorer counts each actor's effective judgment once per definition publication, virtual definition, or rafsi pair.
Support sums weights for blessings. Opposition sums weights for curses. Net support equals support minus opposition.
A deprecated definition contributes no score and sorts after every active definition in its word and language context.

A publication alone gives its author no automatic blessing. The reference client publishes a separate signed author blessing with each definition or rafsi claim.
This is client behavior, not a condition for valid publication. Other clients and importers can publish without that judgment.
A new revision receives no automatic transfer of other people's judgments.
Virtual candidates use only judgments on their own exact virtual target. The scorer never inherits judgments from their base publications.

### Bounded calculation

Full enumeration can take exponential work. Version 1 preserves that mathematical target and permits certified numerical intervals.
An interval contains a proved lower and upper bound. It is not a probability or confidence percentage.
A score result names both snapshot and logical-inventory digests, view event, local overlay digest, algorithm, work budget, and completed work.

The reference algorithm maintains complete stages of simple-route prefixes. Each prefix contains visited actors, an endpoint, and its outgoing mass.
Initialize one prefix per positive root with mass `H*q` and a visited set containing that root. Omit zero-mass prefixes.
Initialize each actor's lower weight to its q.

Before costing a stage, merge prefixes with identical visited actor sets and identical endpoints. Sum their outgoing masses exactly.
Visited sets contain continuity-group actor IDs. Prefix order does not affect merging or cost.

A stage attempts every positive-share edge of every merged current prefix.
Outgoing degree counts positive entries in the effective matrix P.
Its cost is the sum of those outgoing degrees, including attempts that repeat an actor or encounter a route refusal.
Compute that cost before expansion. If it exceeds the remaining budget, stop before the complete stage.

A prefix holds outgoing mass m before edge shares. An allowed edge of share p adds m*p to the destination's lower weight.
Queue outgoing mass alpha*m*p for the next stage. These operations place alpha after the first hop, as the route formula requires.

Discard repeated-actor edges, forbidden entries under the selected profile, and zero masses.
Do not redistribute them. If no prefixes remain, the result is exact.
Identity order determines stable serialization only. It never selects a partial stage for deeper expansion.

At the limit, aggregate every unexpanded prefix's outgoing mass by endpoint into vector b.
This aggregation scans prefixes once. It does not enumerate their neighbors again.
Set `f = Pᵀ*b`.
This first relaxed step ignores visited-set restrictions and route refusals, so it supplies an upper bound, not additional lower credit.
The lower result remains the completed-stage totals L. For the upper result, add these vectors to L:

```text
f, alpha*Pᵀ*f, ..., (alpha*Pᵀ)^64*f
```

Then add this scalar tail bound to each actor's upper endpoint:

```text
alpha^65 * sum(f) / (1-alpha)
```

Each allowed continuation occurs in this nonnegative relaxed walk sum. Extra repeated routes only enlarge the upper bound.
Under `simple-routes-shun-v1`, unfinished upper bounds can also include routes that effective shuns forbid.
The result's algorithm name identifies that profile. Its `exact` flag identifies whether exploration completed.
An unfinished upper endpoint does not measure received influence.
Rows sum to at most one, so the stated tail contains every remaining contribution. Empty b gives exact bounds.
The largest useful complete stage depends on the graph. A high-degree graph can stop before its first stage.

This profile avoids a separate unbounded pass over all prefix-neighbor pairs for an exact frontier.

The reference intervals for `simple-routes-bounds-v1` and `simple-routes-shun-v1` use exact rational arithmetic.
A result bearing either exact profile name must equal its reference intervals.
A derived certified profile with outward rounding must enclose its reference intervals and identify its own calculation profile.
It cannot claim an ordering that the reference bounds do not establish.
More complete exact stages use a larger declared budget.
Methods that prove tighter bounds also need a distinct profile name.

Derived profiles preserve their reference route rule.
The two exact profiles have different route rules.
`simple-routes-shun-f64-v1` shares the shun route rule and uses non-certified arithmetic.
Its estimates, comparisons, and availability follow the approximate subsection below.
A new signed view selects any change of route rule or arithmetic.
Do not rewrite an existing view publication or reinterpret its selected profile.

The expansion budget does not bound graph construction, memory, rational sizes, or matrix work.
A server can return a resource-limit error.
An unfinished calculation cannot supply a final exact or certified score.
The float profile requires a completed upper-estimate phase before it supplies an explicitly approximate score.

For either shun profile, the reference implementation stores at most 100,000 effective refusal pairs in sorted lists indexed by target.
For each permitted non-repeat attempt, it searches for a common actor between the visited set and the target's refusal list.
It iterates the shorter list and searches the other sorted list.
Each searched element counts as one refusal test. An empty target list requires no tests.
The limit is 10,000,000 refusal tests across committed stages of one calculation.
No separate exclusion set is copied into each prefix.
If a refusal limit fails, the implementation returns a resource failure without committing the partial stage.
These limits bound resources. They do not change signature validity.
These two refusal limits do not apply to `simple-routes-bounds-v1`.
Public shuns retain their direct-edge effect under that profile.

For signed judgments, add blessing intervals and subtract curse intervals in the opposite endpoint order.
If support is `[b0,b1]` and opposition is `[c0,c1]`, net support is `[b0-c1,b1-c0]`.
For candidates with the same weighted context graph, compare their score difference per actor before summing bounds.
Let each actor's coefficient be its scoring verdict on A minus its scoring verdict on B, with bless=1, curse=-1, and absence=0.
Only effective judgments on eligible targets supply scoring verdicts. Deprecated or unavailable targets never acquire a lead through raw historical judgments.

Conflicted or suspended judgments contribute absence. Their visible history remains unchanged.
Sum the smaller endpoint product for the lower difference bound and the larger product for the upper bound.
The coefficient can be -2, -1, 0, 1, or 2, because a bless-versus-curse comparison differs by two.
For positive coefficients, use lower weights in the lower result and upper weights in the upper result.

For negative coefficients, reverse those endpoints before multiplying. Zero coefficients contribute zero.
Shared judgments cancel exactly. A positive lower difference bound proves that A outranks B.
For different context graphs, subtract separate score intervals instead. Word-scoped rafsi comparisons often require this conservative case.

Overlapping intervals remain unresolved. Exact equal scores remain ties.

The default list first partitions candidates by status. Only active candidates form the successive nondominated layers.
An active layer contains only active candidates. A nondominated candidate has no certainly higher candidate among the remaining active candidates.
Deprecated candidates, including deprecated-base virtuals, follow in retired layers after every active candidate.
Their `[0,0]` score values remain on score objects but take no part in dominance or active sublist positions.

Stored native definitions, imports, and virtual definitions use the comparison rules of their selected profile.
Within a layer, start with full target ID order for stable presentation.
Label the result as presentation order. The client offers more computation and exposes the intervals.

In each active layer, select candidates only when the view's trust graph shows that every effective reviewer lacks influence.
For each reviewer, start with the view's resolved trust graph and its positive-share edges.
For either shun profile, remove each actor whose effective shun applies to that reviewer, along with that actor's edges and root weight.
For `simple-routes-bounds-v1`, use the resolved graph as it stands.
A reviewer has influence for this order if a root with positive weight can reach the reviewer in the resulting graph.
A root can reach itself. With H zero, only roots count. With positive H and alpha zero, only roots and their direct contacts count.
A shun against an intermediate actor can forbid a route for scoring and still leave it available for this order.
A judgment from a person with zero influence leaves this order unchanged.
Candidates with influential judgments or unresolved score or reviewer evidence keep their positions.
Sort the selected candidates in this group order, then by full target ID within each group.
Write them back into their original slots.

1. Stored imported definitions.
2. Stored native definitions and virtual definitions whose base has a reviewed frame.
3. Virtual definitions whose base frame is unreviewed.

A valid native publication with an explicit predicate frame supplies its author's review claim for that frame.
An imported frame counts as reviewed only when its exact base body's `legacy.conversion.review` equals `reviewed`.
These are provenance claims, not guarantees of expertise or correctness. A frame must still permit the requested conversion.
An unavailable or uncomputable virtual never receives this preference. Without a computable virtual, the ordinary import remains in the list.

This rule adds no numerical score, author weight, blessing, or reviewer.
Apply the rule to each completed layer as a whole. A pairwise native-versus-import tie exception cannot replace this deterministic ordering.

A resumable calculation retains its complete-stage prefixes and lower totals. It never resumes by treating upper-bound contributions as exact credit. It never silently substitutes a hop limit or random estimate.
Graph comparison, cached weights, and retained prefixes must use the same profile.
Under either shun profile, they must also use the same effective refusal relation.
Under `simple-routes-bounds-v1`, ignored refusal data must not divide otherwise identical weighted graphs.
Identical visited sets and endpoints still merge because they imply identical accumulated refusals within that graph.

An effective reviewer with zero influence remains a direct reviewer. It does not become an absence of judgments.
Declared incoming heeds show potential sources. They do not prove that a route delivered a measured amount.
A list of shunners alone does not prove that those actors occurred on a route that supplied a reviewer.

### Approximate shun calculation

`simple-routes-shun-f64-v1` is a distinct non-certified calculation profile.
It preserves simple routes, own and outward allowances, continuity, scoped trust, eligibility, and the shun refusal rule.
Signed parameters and private weights retain their rational encodings.
Only unsigned calculation results use binary64 numbers.
Binary64 is IEEE 754 double-precision arithmetic.
Use round-to-nearest, ties-to-even, and stable actor, edge, refusal, and prefix order.
Use Neumaier compensated addition throughout numerical accumulation.
Neumaier addition retains corrections alongside the running sum.

#### Input conversion and row preparation

Resolve continuity, duplicate destinations, scope conflicts, clears, and private replacement before normalization.
Normalize retained positive weights before removing blocked destinations. Removed shares never redistribute.
Let `w_i` be those rational weights. An empty row stays empty.
Find `m = max(w_i)` through exact rational comparison.
Compute each `r_i = w_i / m` as an exact rational division before conversion.
Each ratio lies in `(0, 1]`. Convert it separately to normal binary64.
Never sum unlike rational denominators for float row normalization.

Compute `s = compensated_sum(r_i)` from the converted ratios.
If `m > 1`, use `p_i = r_i / s` without converting the raw maximum.
Otherwise, compare `m * s` with one exactly.
Interpret the finite binary64 `s` as its exact rational value for that comparison.
This multiplication does not sum raw weights. Charge its arithmetic and temporary storage to preparation.
If `m * s <= 1`, keep `p_i = to_f64(w_i)` unchanged.
This is the no-scaling branch. Do not compute an approximate reciprocal of `m`.
In the other branch, use `p_i = r_i / s`.
The branch uses rounded `s` and does not claim exact classification at a rational sum of one.

Inputs include converted weights, ratios, shares, `q`, `H`, `alpha`, and `T`.
The input guard tests the converted binary64 value.
A subnormal conversion or a positive input that converts to zero gives `numeric_unavailable` for that graph.
An exact input below the smallest normal value is accepted if conversion rounds it up to that normal value.
Subnormal numbers lie below binary64's normal positive range.
Zero remains allowed only where the parameter permits mathematical zero.
Reject nonfinite arithmetic and invalid or reversed estimates.
A raw weight outside binary64 range need not fail when its scaled ratio remains normal.
Weights `2^1100` and `2^1000` can normalize. Weights `2^2000` and `1` fail because their small ratio cannot remain normal.
The no-scaling branch also rejects a raw weight that cannot become normal binary64.

Accept a materialized row only when its compensated total is at most binary64 `1.0 + 1e-14`.
The ceiling has bits `0x3ff000000000002d`. Round the compensated total once before comparison.
Accept equality and reject the next representable total above the ceiling as an invalid graph.
The normalization helper tests its full unblocked output and its surviving row after blocking.
Do not clamp accepted shares or renormalize them after blocking.
The tolerance means that the tail expression remains approximate and does not inherit the exact row-sum proof.

#### Propagation, availability, and numerical error

Commit complete route stages only. Pending stages do not alter retained lower estimates.
Use the reference 65 relaxed vectors and scalar tail as approximate estimates, without a certified enclosure claim.
A completed exploration remains numerically approximate. It never emits `exact: true`.
A budget-limited exploration can supply a range only after its upper-estimate phase finishes.
A graph stopped during that phase supplies progress but no score, comparison, or automatic assignment.
Keep availability, exploration completion, and historical completeness separate.
Missing evidence never becomes a zero score. Retain performed work and all applicable failure causes.
A missing definition score makes definition layers incomplete. A missing rafsi score alone does not.

Propagated masses include prefix masses, route products, and relaxed-vector entries.
Flush an exact positive propagated value below `f64::MIN_POSITIVE` to zero and drop its prefix or term.
Increment `flushed_terms` once per drop.
Discarding a pending stage adds no second count for the same drop.
Detect this boundary through operand exponents and significands, even when the product rounds up to the smallest normal value.
Apply the same rule to initial `H*q` mass and propagated tail contributions.
Do not count descendants that a dropped prefix never creates or structural zeros.
Progress and terminal results report per-graph counts and their word total without charging in-call reuse twice.
Accumulator corrections and signed differences are exempt from the subnormal guard.
Computed margins use ordinary binary64 arithmetic and can round to zero.
Flushing must not make an unrelated ordinary target unavailable.

Let `d` be the deepest committed route prefix used by the completed estimate, including its retained frontier.
Count root depth as zero and exclude uncommitted stages. The constant below includes the 65 relaxed steps.
Use the maximum contributing graph depth for each comparison.

```text
factor(d) = max(1e-12, (2*d + 140) * 2^-52)
flush_margin(g) = flushed_terms(g) * 2^-1018
margin(d, M, F) = compensated_sum(factor(d) * M, F)
```

For one graph, use `F = flush_margin(g)` in every margin.
For separate graphs, sum the terms once per distinct contributing graph.
The absolute term covers counted drops and adds no unconditional floor. Never replace `M` with `max(M, 1)`.
`2^-1018` is sixteen times `f64::MIN_POSITIVE`, above the factor of ten from `alpha <= 9/10`.
This depth factor and flushing allowance form an engineering error model, not a certified error bound.
Serialize depth, the relative factor, each graph's absolute term, and any combined cross-graph term.

#### Comparisons and rafsi decisions

Cancel identical actor verdicts before comparing targets on the same graph.
Then use `M = compensated_sum(abs(c_i) * U_i)` for remaining verdict differences `c_i` and completed actor upper estimates `U_i`.
A strict lead requires the lower difference to exceed `margin(d, M, F)`.
Separate graphs use both candidates' upper support and opposition masses without actor cancellation.
A zero mass establishes no lead. Keep unresolved alternatives together and collapse strict-comparison cycles before constructing layers.
Do not use fuzzy equality as a sorting comparator.

For actual positive support, set `M_P = compensated_sum(support.upper, opposition.upper)`.
Require `net.lower > margin(d, M_P, F)`. Otherwise positive support is not established.
For threshold `T`, include `abs(T)` in that mass and accept `net.lower - T >= -margin(d, M_T, F)`.
Store decisions in results. Rendering never recalculates them from rounded decimals.
The inclusive tolerance can accept a tiny threshold miss or withhold a tiny real lead.

Eligible-competitor potential uses its upper net estimate and `M_P`, not its actual-positive flag.
It is nonpositive only for structural known zero or `net.upper < -margin(d, M_P, F)`.
Otherwise potential remains possible. A missing upper estimate makes it unavailable.
For an `unknown` pair, apply the same potential test to its retained judgments.
Missing history or an unfinished upper phase makes that potential unavailable.

Structural known zero comes only from graph structure and retained judgment signs.
No root, permitted route, or judgment can give the target positive support.
Never infer it from computed values. A flushed zero is never structural known zero.
A zero-weight reviewer remains a reviewer.

Automatic selection requires eligibility, actual positive support, and threshold acceptance.
The candidate must lead over each eligible competitor with possible potential.
Unavailable eligible potential blocks selection.
An `unknown` pair with the same spelling blocks selection if its potential is possible or unavailable.
A nonpositive competitor does not block selection.
Unidentified claims remain a disclosed coverage limit. Uniqueness stays conditional on known identified inventory.
Use these rules in place of the certified comparison and rafsi tests for this float profile.
Keep all status partitions and eligibility gates.

#### Derived bindings

The row preparation contract is `jvc-f64-rows-v1`.
Bind derived results to the profile, core artifact, format contract, signed parameters, and complete resolved graph.
Include canonical actor order, root and share bits, refusal relation, snapshot, view, overlay, mode, and requested context.
Fractional result numbers never enter signed-record canonical JSON.
An interpretation or schema change invalidates older derived caches, compact records, and checkpoints through their versioned bindings.
It does not migrate or rewrite signed records.

### Rafsi decisions and future edits

The following certified tests apply to the two exact profiles. The float profile uses the approximate tests above.
An eligible rafsi pair has positive support only when its net lower bound exceeds zero.
Each actor has one judgment register per pair, regardless of the number of publishers or duplicate claims.
Concurrent opposite judgments on that pair conflict. A causally later judgment changes the actor's opinion for the pair.
Automatic assignment requires a net lower bound at least rafsi_threshold. A view must set this threshold above zero.

Competing pairs have identical rafsi spellings and different word IDs. Distinct spellings never compete through this rule.
A unique preferred assignment requires a qualifying pair with a certified lead over every eligible competitor with positive net upper bound.
An `unknown` pair with the same spelling blocks automatic selection if its potential net upper bound exceeds zero or is unavailable.
Compute that bound from retained pair judgments. A proved nonpositive bound cannot defeat a positive candidate.

If a missing claim body leaves the spelling unknown, report the gap in coverage.
Automatic preference is conditional on the known, identified inventory. A later body can reveal a new competitor and change it.

Otherwise, tools expose alternatives or an unresolved assignment. They must not quietly choose a new rafsi for generation.
Known historical assignments remain visible with their provenance. Their historical status does not manufacture modern endorsements.

Automatic blessing of future revisions is outside version 1. The frontend can offer notifications and an explicit review queue.
A later extension needs precise branch, author-transfer, revocation, and cutoff rules before it can move any endorsement.

## 9. Git repository layout

A body is the larger content named by a signed header.
The distinction permits selective retention without discarding that signed header. It does not require separate Git files.
The canonical carrier puts an envelope and its available body together in each record.
An import selection lists exact imported publications accepted by a view. It is separate from the server's complete inventory.

A conforming checkout has this layout:

```text
format.json
manifest.json
.gitattributes
records/<first-two-hex>/<part-number>.jsonl
import-selections/<first-two-hex>/<remaining-hex>.json
README.md
```

Format.json contains exactly `{"format":"jbovlacku-git","version":1}` without a final newline.
The attributes file contains exactly `* -text -ident -filter` followed by LF. Tools read Git blob bytes rather than transformed worktree bytes.
A validator rejects a transformed checkout whose bytes differ from its declared snapshot.

Each record contains exactly envelope and body. Envelope has the shape from section 3. Body is a canonical JSON object or null.
A present body must match its header's hash and byte count. A null body means unavailable, not an authenticated empty body.

A null content descriptor requires a null body. Unsupported or invalid action content can remain stored with its authenticated header.
Section 3 gives the level of each fault, and section 4 gives its effect. A fault does not alter the signed bytes.

Partition records by the first two digest digits after the `jve1:` prefix. Sort each partition by full event ID.
Pack consecutive canonical JSON lines greedily into parts of at most 8 MiB. Each line ends with LF.
The size includes each final LF. Canonical key order puts body before envelope, regardless of illustrative field order elsewhere.

Number parts from `000000` without gaps. Part numbers use at least six digits and more digits when needed. Empty partitions have no files. Duplicate IDs, blank lines, and comment lines are invalid.
There is no limit on the number of parts in a partition. A reader or writer may set a local part-count quota, but that quota is off by default and is not a format rule. The 8 MiB limit for each part stays a format rule.

The layout avoids one indefinitely growing Git blob. Consumers can run `jq '.body.text' records/*/*.jsonl` directly.
The export command also provides a single JSONL stream. No separate dictionary projection is required.
A record's presence does not establish its current authority or eligibility. Consumers need the state evaluator for those decisions.

Import-selection paths split their 64 digest digits into two characters and the remaining 62.
Each file contains canonical bytes without a final newline. Its content ID must reproduce its filename.
Only regular files are permitted. Reject symlinks, executable modes, submodules, path traversal, and unexpected paths.

README is untrusted documentation without authority. Tools never execute it or repository hooks.
README is excluded from the snapshot digest. Fixed format and attribute files must match the stated bytes.

Servers can store bodies separately internally and deduplicate identical content. This does not change the Git representation.
If any retained body matches an envelope's descriptor, canonical export includes it in every matching record.
All copies of one body hash must agree. A descriptor with an incorrect byte count cannot consume that body.
Body objects with no matching retained event remain a local cache outside the canonical snapshot.

Local refusal by body hash takes precedence over copying content from another record or peer.
Two different byte strings that reproduce one body ID create a hash collision. Quarantine both and fill neither until the collision is resolved.
An identical selection-hash collision makes the affected selection unavailable. An invalid claimed hash alone never quarantines matching valid bytes.

The manifest contains exactly these fields:

```json
{
  "version":1,
  "events":{"count":0,"hash":"sha256:<digest>"},
  "bodies":{"count":0,"hash":"sha256:<digest>"},
  "import_selections":{"count":0,"hash":"sha256:<digest>"}
}
```

The events hash covers canonical envelope lines in global event-ID order, each followed by LF. It excludes the containing record and body.
It binds the selected signature bytes. The count states its number of envelopes. An empty stream hashes the empty byte string.

Bodies hashes the canonical sorted array of distinct retained body IDs. Import_selections hashes the equivalent array of retained selection IDs.
Their counts state the array lengths. These content hashes and the canonical filling rule determine each record's body representation.
The snapshot ID hashes canonical manifest bytes, without a final LF, using the sha256 prefix form.
Source-file digests and local-overlay digests use that same string form.

Git and HTTP compute the same manifest from the same retained objects. File partition boundaries do not enter those hashes.

The logical-inventory digest hashes a canonical object with exactly events, bodies, and import_selections.
Each field is a sorted array of its retained IDs. Signature variants do not enter this digest.
Ranking metadata carries both digests. Equal logical digests identify equal known input, not global completeness.
A changed valid signature variant changes the carrier snapshot but not this logical digest.

The dictionary merger examines both snapshots in quarantine and unions their accepted envelopes.
For identical event IDs, canonical headers must agree. Merge valid signature variants under section 3.
Union matching bodies and import selections, then apply the receiving operator's explicit retention policy.
Fill available bodies into every matching record and rebuild the manifest. Line order never establishes semantic time.

Ordinary Git line merging does not replace this procedure.

Carrier history is optional. An operator can rebuild it without refused bodies while preserving author signatures.
A receiver retains accepted events when a remote rewinds refs or advertises fewer objects.
A smaller remote snapshot is a transport observation, not an authenticated user deletion.

## 10. Exchange, omission, and local retention

Peers exchange manifests, event envelopes, and bodies by content ID. Receivers recompute every received digest.
A missing object is `missing`. An explicit local refusal is `withheld`. Neither state means an empty object or a withdrawn opinion.
A server's claim that another server withholds an object is not authoritative.

The HTTP carrier provides a stable snapshot inventory and object reads. Pagination remains tied to that snapshot.
An envelope read for a snapshot returns the exact signature variant committed by that snapshot. Event identity remains independent of that representation.
A server retains those representations for every advertised snapshot, or expires the snapshot explicitly. It never substitutes the latest variant silently.

A cursor is a server-issued page position. It never establishes semantic time.
An expired cursor requires a new manifest and set reconciliation. Existing accepted events remain retained.
Repeated uploads of the same event are safe and never multiply influence.

A successful admission receipt means that this server stored the event under its stated policy.
It does not promise global delivery, permanent retention, or endorsement. The client can send identical signed bytes to another server.
Peer omission remains possible. Compare independent servers and retain known key frontiers to detect some omissions.
No finite collection of peers proves that no hidden branch exists.

Local retention has three separate controls:

| Control | Effect |
| --- | --- |
| Hide | Omit content from ordinary presentation, but retain its bytes. |
| Refuse body | Retain its header and hash, but stop storing and serving its body. |
| Refuse event | Omit its envelope and accept possible gaps in dependent history. |

Body refusal is the normal content-moderation tool. Refusing a signature-accepted header carries a larger cost.
If an operator refuses that envelope, it must exclude that issuer's whole stream from its advertised dictionary inventory.
This avoids publishing an apparently current prefix after knowingly removing a replacement or lifecycle event. Dependent successor streams can become pending.

A private refusal ledger identifies hashes, affected issuers, and operator reasons. It is not a public dictionary shun record.
The receiver consults that ledger before refetching excluded bodies. Peer possession does not override local refusal.
The operator can export the ledger separately, with an explicit privacy warning for its reasons.

Body refusal also expires advertised snapshots that serve the refused bytes. Historical snapshot requests then return HTTP 410 rather than serving those bodies.

Removing a body from the current checkout does not purge historical Git objects.
A physical purge must remove every retained carrier ref, reflog, pack, cache, and backup that contains those bytes.
A fresh repository with the retained event set is the reference safe reconstruction method.
Other operators and prior recipients can retain their copies. The protocol promises no universal deletion.

Signed headers also contain arbitrary bytes. Refusing one can make descendants pending even when their signatures still pass.

### Derived conversion indexes

Lexical search indexes virtual definitions by their canonical converted spelling, converted text, and new place 1 glosses.
Canonical converted spellings retain every ordinary non-pattern match class, including prefix, token, and subsequence matches.
Within one match class, matching stored headwords precede virtual spellings. This preference changes presentation order, not membership.
Pagination retains every hit. Pattern search keeps its separate stored-spelling rule below.
The [frontend specification](frontend.md#search-package-contract) defines conversion-capable package version 3 and its bounded row and manifest shapes.
It uses candidate `target` IDs, with a virtual descriptor and `base_body` hash for each virtual row.
A virtual row has no event, issuer, stored body hash, or independently claimed classification.
Its `word` is the canonical converted word. Its `base_word` preserves the exact base spelling.
Aliases remain page placements established by morphology. They never alter a target or merge word identities.

A consumer that receives a package from another peer resolves the descriptor's exact base event and authenticates its body against that event's signed content descriptor.
The authenticated hash must equal `base_body`. The descriptor must reproduce the row's virtual target.
The consumer recomputes the converted word, language, text, frame, and glosses under `place-conversion-v1`.
Disagreement makes the row unusable. Missing or withheld evidence makes its coverage unavailable. The consumer never accepts the other peer's row as it stands.
Admission of a derived row never grants base eligibility, imports content into an accepted selection, or supplies editorial influence.

Version 3 retains structured frame content and enough base and rafsi evidence for the declared morphology coverage.
Its manifest pins the morphology identifier and version under the [package contract](frontend.md#search-package-contract).
Alias recovery uses that profile and the snapshot's retained rafsi assignments on stored rows. It never substitutes the client's current profile.
The consumer resolves conversion-shaped queries against that evidence. It never enumerates every possible rafsi spelling.
Competing established bases retain separate virtual targets and groups. Missing assignment evidence supplies an unresolved analysis rather than a guessed match.
All generated rows and query alternatives follow the ordinary search and work limits.
Pattern search scans stored headwords and rafsi without expanding virtual conversions.

Earlier packages without those fields do not supply conversion coverage. They require reconstruction from retained base records, not guessed field upgrades.
The client exposes incomplete coverage and never uploads a local query silently to compensate.
Derived package hashes authenticate package bytes, not the truth of their content. For a package from another peer, signed base records remain the evidence for recomputation.
Virtual lookup requires its descriptor as well as its ID. An ID alone does not reveal the base preimage.
Immutable event APIs remain restricted to signed `jve1:` events. A virtual lookup returns a derived candidate, never an invented signed event.

### Optional derived embeddings

An embedding is a numerical representation used to compare meaning.
Embeddings are external service artifacts, not dictionary events, author judgments, or part of the canonical repository manifest.
Deleting an embedding cache does not change signed publications, candidate identities, or judgments.
Peers can exchange these artifacts separately to avoid repeating expensive inference. Each operator chooses accepted profiles and producers.

A profile describes one vector space and its input rules. Its ID hashes its canonical JSON bytes with the sha256 prefix.
The profile contains exactly version, model, revision, artifacts, provider, runtime, epoch, dimension, encoding, normalization, distance, document, query, and parameters.
Version is 1. Model is the exact requested model string. Revision is an immutable revision string or null when unavailable.

Artifacts is a sorted array of known model, tokenizer, or runtime content hashes, with no duplicate entries.
Provider is a nonempty descriptive identifier. Runtime is null or an object containing name and version.
Epoch is 16 random bytes as lowercase hexadecimal, identifying this declared vector-space generation.

Dimension is an integer from 1 through 65,536. Encoding is f32le. Normalization is unit-l2 or none. Distance is cosine or dot.
Parameters is an explicitly open canonical JSON object containing nonsecret adapter parameters. The entire profile has a 64 KiB limit.

It never contains API keys, bearer tokens, private endpoint credentials, or private draft text.

Document and query each contain recipe, task, prefix, and truncation. Recipe is a versioned identifier, and task is a nullable provider task string.
Prefix is a literal string, including intentional whitespace. Truncation is reject or a versioned, deterministic recipe identifier.
Silent provider-side truncation is not a conforming profile. An adapter must detect or explicitly characterize it before enabling cache sharing.

A profile alone is a metadata claim. The receiving operator must establish that its query adapter produces compatible vectors.

The reference document recipe is `definition-json-v1`.
It accepts an authenticated publication's interpreted content or the exact virtual projection from `place-conversion-v1`.
Construct a canonical object containing exactly language, text, glosses, and places from that content.
Apply all definition and place defaults before constructing this derived input. The original signed base body remains unchanged.
Text is the candidate's rich text. Glosses is its top-level gloss array. Places is its frame's interpreted place array, or an empty array without a frame.
Encode that object as canonical UTF-8 JSON, prepend the profile's literal document prefix, and hash the resulting input bytes.

Virtual definitions use vectors associated with their own targets and exact converted input hashes.
Shared provenance or semantic similarity never permits substituting the base vector. Similarity between vectors never establishes identity or a valid permutation.
An existing vector can satisfy a new explicit target association only when its profile and full recomputed input bytes match exactly.
Spelling aliases share the virtual's target and vector. They do not trigger separate inference.
The recipe name stays `definition-json-v1` because its input object and byte encoding remain unchanged.
Its virtual input requires the authenticated projection, not an invented signed body.

The recipe excludes the headword, votes, source attribution, etymology, examples, and notes. Another recipe requires another profile.
The reference query recipe is `literal-query-v1`: exact UTF-8 query text after its literal query prefix, without hidden normalization.
Input hashes use the sha256 prefix form. The adapter rejects malformed Unicode and inputs above its declared limit.

Changing dimensions, prefixes, pooling, quantization, input recipes, normalization, or model revision creates a new profile and index.
Matching model names and dimensions alone do not establish compatibility.
A hosted model without an immutable revision needs an explicit epoch and an identified query adapter.
Consumers do not silently merge that profile with independently generated vectors from another endpoint.
Compatibility probes can reveal drift, but cannot prove that a hosted alias never changes.
A detected change suspends that index until compatible query computation or a new profile becomes available.

The operator exposes unknown revision and routing provenance instead of inventing reproducibility.

A vector object contains dimension times four bytes, using little-endian IEEE 754 binary32 values.
Reject NaN, infinity, a zero vector for cosine, and a byte length that disagrees with the dimension.
For unit-l2, require the norm to differ from one by at most 0.0001. Do not silently renormalize a signed artifact.
A vector part concatenates equal-length vectors. An index part is a canonical JSON array with one entry per vector, in full target-ID order.

Each index entry contains exactly `target`, `event`, `body`, `virtual`, `base_body`, `input`, and `extraction_version`.
Target is a definition publication ID or virtual definition ID. Input is the exact recipe input hash.
`extraction_version` is the semantic projection version defined under [semantic target admission](#semantic-target-admission), for both publication and virtual entries.
For a publication, target equals event. Body is that event's authenticated body hash. Virtual and base_body are null.
For a virtual, target is its `jvv1:` ID. Event and body are null. Virtual is its descriptor, and base_body is the exact authenticated base body hash.
These null fields are required. A virtual entry never invents a publication event or converted body hash.
The descriptor must reproduce target, and its exact base event must authenticate base_body.
A part contains at most 8,192 entries. Both its vector and index objects have an 8 MiB uncompressed limit.
Parts can split a large dictionary into bounded transfers. A missing part leaves explicit partial coverage, not an empty dictionary.

A derived manifest contains exactly version, profile, producer, created_at, and parts.
Version is 1. Profile is its hash. Producer is an Ed25519 identity. Created_at is an informational UTC timestamp.

Each part reference contains index, vectors, count, and vector_bytes. Index and vectors are content hashes. Count and vector_bytes are positive integers.
Parts sort by index hash without duplicates. The manifest has at most 4,096 parts and a 1 MiB limit.

A target cannot appear twice across parts of one manifest. The receiver also detects overlapping targets across accepted manifests.
Different valid vectors for the same target and profile are conflicting cache claims, not replacements chosen by arrival time.
The operator chooses a producer or recomputes the affected vector. It does not average conflicting vectors silently.

The producer signs the canonical manifest with the same SSHSIG algorithm profile as dictionary events, under namespace `jbovlacku-derived-v1`.
The signed message is `jbovlacku-derived-v1`, one LF, and canonical manifest bytes. The signature does not enter the manifest hash.
The transport bundle contains exactly manifest and signature. This artifact has no dictionary predecessor chain and grants no editorial influence.

Producer trust is an explicit service configuration, independent of linguistic roots and heeds. Unknown producers do not influence semantic search by default.
Revoking a producer suspends its unreviewed artifacts under local cache policy. It does not deprecate dictionary content.

Before indexing a shared artifact, the receiver authenticates the producer and hashes each object.
It must make sure that dimensions and finite values satisfy the artifact profile.
It then applies the same [semantic target admission](#semantic-target-admission) that governs locally generated vectors and search hits.
A valid producer signature proves provenance, not that inference produced the claimed vector.
Trusted producers, reproducible model artifacts, and optional spot recomputation address that remaining trust decision.
The receiver never downloads or executes model code merely because a peer profile names it.

A virtual entry remains active only while its exact base selection, status, content availability, and conversion remain eligible.
Base withdrawal, selection removal, or withholding removes that entry from live search. Historical artifacts retain their exact original target.
Restoration permits activation only after the same checks pass again.
A base revision or rule change creates a new target and requires its own entry with a freshly computed exact input hash.
Identical input bytes retain the same content hash. They never merge targets, judgments, or provenance.
A revision alone never moves or deactivates an earlier target's entry. Its exact base eligibility still controls activation.

Bounded normal indexing jobs cover at most four valid virtual targets per exact base event.
All semantic coverage uses the [coverage object](#semantic-coverage) below, including profiles, search responses, and derived-data reports.

#### Semantic target admission

One admission procedure governs both signed and virtual targets before indexing or returning a semantic hit.

The semantic extraction version identifies the core projection used to build the embedded input.
It is a positive integer, currently `6`, exposed by `SEMANTIC_PROJECTION_VERSION` in the shared core.
It applies to native, imported, and virtual targets. It is separate from the Lensisku import string in `legacy.extraction`.
For a virtual, it versions the semantic input projection of computed content. The conversion rule remains `place-conversion-v1`.

Each retained association and shared index entry carries this integer as `extraction_version`.
Admission requires a supported matching semantic projection version, the full profile, target binding, and recomputed recipe input.
An absent, unknown, or mismatched version prevents activation. The receiver never substitutes the import string or guesses a projection version.

The receiver selects its snapshot and view, authenticates the target's content, and derives language locally.
Shared artifacts need not carry snapshot, view, or language. The receiver builds its local association under that selected context.
The target must be active and eligible under that context. The vector must satisfy the profile's dimension, encoding, and normalization rules.

For a publication, `target` equals its exact event ID.
Its event and authenticated body hash must match the artifact entry or retained association.
The receiver derives the word and language from that content and records its snapshot's exact envelope representation in the local association.
Later local reads match that representation, word, and language. The shared entry needs no separate envelope hash.
Its `virtual` and `base_body` fields are null.

For a virtual, `target` must equal the hash of its exact descriptor.
The snapshot authenticates the descriptor's base event, its envelope representation, and its body hash, which must equal `base_body`.
The shared core must reproduce its canonical converted word, language, and projection under the descriptor's conversion rule.

The receiver constructs the full recipe input bytes under the same profile and semantic extraction version. Their hash must equal the entry's `input`.
A retained local association must also match its stored input bytes.
Its own event and body fields are null. It needs no envelope or signed body of its own.

Missing content, mismatched bindings, invalid permutations, or unresolved eligibility prevent admission for either target kind.
They never supply a zero vector or a guessed base-vector association.
Trusted admission projections can establish these bindings without rereading original bodies during a scan. They must retain the same authenticated evidence.

#### Semantic coverage

`SemanticCoverage` is the single coverage object for one profile, snapshot, view, and selected language scope.
It contains exactly these fields:

```text
SemanticCoverage = {
  signed: {indexed: integer, eligible: integer, pending: integer, failed: integer},
  virtual: {indexed: integer, eligible: integer, pending: integer, failed: integer},
  undetermined_bases: integer
}
```

All counts are nonnegative safe integers. `signed` counts publication targets, and `virtual` counts virtual targets.
Each target counts once by full target ID, even when aliases share it or several targets reuse identical vector bytes.
For each kind, `eligible = indexed + pending + failed`.

`eligible` counts known active candidates that pass selection, status, content, and conversion requirements in the selected context.
`indexed` counts those candidates with an admitted, compatible vector and an exact current association.
`pending` counts the remaining candidates awaiting preparation, queued work, an in-flight request, or a selected retry.
`failed` counts the remaining candidates with a known failure that blocks their current attempt, including `input_limit`, invalid vectors, and parked failures.
An available admitted vector takes precedence over a failed earlier attempt. A selected retry moves a failed target to pending.

`undetermined_bases` counts selected bases whose missing content, unresolved status, or missing evidence prevents determination of their eligible virtual targets.
Count each such base once, rather than inventing between one and four failed virtuals.
A known null frame or unsupported permutation determines zero targets and adds nothing to this count.
Missing alias analysis alone adds no undetermined base when the canonical conversions remain computable.
Known deprecated and unselected bases add nothing to semantic eligibility or `undetermined_bases`.

The term unavailable maps to `pending` when a known eligible target awaits work, or `failed` when a known failure blocks it.
If the target set itself cannot be determined, use `undetermined_bases` instead of invented virtual counts.
Inactive, ineligible, and unresolved targets stay outside both eligible totals. Their status and reasons remain available through ordinary candidate diagnostics.
Nonzero pending, failed, or undetermined counts identify incomplete coverage. Zero counts describe only the known inventory, not the whole network.

Derived exchange uses these optional endpoints, separate from `/api/v1`:

| Endpoint | Contract |
| --- | --- |
| `GET /derived/v1/profiles/HASH` | Canonical profile bytes matching that hash. |
| `GET /derived/v1/manifests?profile=P&after=ID&limit=N` | Accepted manifest IDs for one profile, sorted by hash. |
| `GET /derived/v1/manifests/HASH` | Signed manifest bundle matching the manifest hash. |
| `GET /derived/v1/objects/HASH` | Exact index or vector bytes matching their content hash. |

The listing returns exactly profile, ids, and next. Next is the last returned hash or null at the end.
Limit ranges from 1 through 1,000, with default 200. Concurrent listings can require another pass and never claim complete network coverage.
GET objects exposes byte length and content hash before bounded download. Compression never changes the hashed uncompressed bytes.

Hosts enforce separate transfer, storage, and inference quotas for derived data. Failure never interrupts ordinary dictionary synchronization.
The canonical import-selection mechanism remains separate from derived manifests. An embedding producer cannot appoint dictionary publications through this API.

## 11. Lensisku import

The import takes immutable source snapshots. Each source manifest records retrieval time, source URL or filename, byte digest, and extraction version.
SQL snapshots and later REST captures remain distinct. The API does not provide a transaction spanning independent requests.
A later field cannot silently overwrite an older row's missing field and masquerade as one source snapshot.

A legacy object contains source, snapshot, extraction, record, locator, original, attribution, conversion, and limitations.
`source` is an HTTPS namespace or stable operator-defined source name. `snapshot` is a source-file digest.
The legacy object also requires `extraction`, a nonempty extraction-version string of at most 80 ASCII characters.

Record contains exactly `kind` and `id`. The ID is the positive numeric ID of the source record.
For an imported definition publication, `kind` must be `"definition"`.
For an imported rafsi publication, `kind` can be `"word"` or `"definition"`, according to the source record.
Locator is a human-readable table or endpoint position, independent of that stable record identity.

Original is an open source object with arbitrary field names and preserved source strings, booleans, nulls, arrays, and objects.
Every source number becomes `{"$source_number":"<original numeric token>"}` during extraction, including integer numbers.
An original source object containing the reserved key `$source_number` becomes `{"$source_object":[[key,value],...]}` instead.
The same escape applies to `$source_object`. Escaped object pairs preserve original key order and recursively encoded values.
This tagged representation preserves fractional and large numbers without violating the protocol's integer restriction.
An escaped source object must contain distinct decoded keys at every level. Reject a duplicate even if the two values agree.

It is an import encoding, not an assertion that the source supplied those tagged objects.
Attribution contains exactly author, editor, author_account, and dates. Author and editor are nullable strings. Dates maps source labels to original date strings.

Author_account is null or an object containing exactly origin, account, username, and evidence. Account is the known numeric source user ID. Username is nullable.
Origin names the canonical HTTPS account system. SQL and API captures of the same account system use the same origin.

Evidence contains exactly kind and source. Kind is source-id or username-lookup. Source is a source reference for the supporting capture or query.
A username-only export cannot invent that numeric association. The importer records separate lookup evidence and its limitations when enriching attribution.

Only source-id evidence establishes source authorship for management or imported status. It needs an explicit numeric author field or a numerically filtered capture.
Username-lookup evidence can support attribution display only. A current profile lookup cannot prove which account authored an older row bearing that username.
The audited listing is `/api/jbovlaste/definitions/list?user_id=ID`. It filters the definition author's numeric ID and returns definition IDs.

Use `source-id` only for a reliable numeric author field or confirmed membership in a capture filtered by numeric author ID.
A placeholder, an editor ID, or a username cannot supply it. Conflicting numeric evidence leaves the row unresolved.
Positive membership supplies current source-id evidence. Missing pages or absent rows do not prove different authorship. Version user IDs identify editors instead.
Conversion contains method, tool, version, model, review, mappings, and warnings.

Method is literal, heuristic, or model-assisted. Tool and version are strings. Model is null or an object with provider, model, and nullable revision strings.
Review is unreviewed or reviewed. Mappings contains objects with field, start, end, and place. Warnings contains explanatory strings.

Field is a strict JSON Pointer (RFC 6901) into legacy.original. It starts with `/`, and a tilde appears only as the escape `~0` (a literal `~`) or `~1` (a literal `/`); a bare tilde or any other escape is invalid. Offsets and place indices follow the conversion rules below.
Literal conversion has no mappings. Reviewed means the importer reports review, not that the historical author signed those annotations. `limitations` is an array of explanatory strings.
The complete source bytes remain separately available in the import archive when permitted.

Importers publish under their own keys. They attest to extraction, not to possession of historical users' signing keys.
A historical author name never becomes a modern key binding without a separate authenticated claim.
An importer never becomes the original author or an organizational signer merely by importing its content.
An importer cannot withdraw an imported publication merely because it signed the extraction. An accepted source author can control definition status under the rules below.
Corrections create new publications with source evidence and parent links.

A view can adopt a corrected import selection. Its previous selection remains available to other readers.
The default view pins exact accepted publications through the import selections in section 8. It does not accept arbitrary new imports because they claim official status.

Retain definitions, notes, etymology, glosses, place keywords, grammatical class, scores, source dates, and available history.
Prepare each imported word spelling as section 3 specifies, then form its word ID with the word-ID normalization.
Keep acute cmevla display marks in `word.spelling`. Retain the exact original spelling in legacy source fields.
If the importer refuses the spelling or the prepared spelling fails the word rules, retain the row in the source archive with an unresolved-mapping notice.
Do not prepare a source rafsi token. If a token is not valid as the `rafsi` of a claim, retain its complete definition row in the same way and publish nothing from that row.
Keep exact SQL place indices when available. Preserve missing API indices as unassigned legacy keywords.

Keep older word-level rafsi and newer definition-level rafsi as distinct source evidence for separate word-level claims.
Official and experimental source fields produce separate imported claims. Each rationale and legacy object identifies its source field.
Both kinds start active and unreviewed, without an importer-created blessing. A source official marker grants no ranking privilege.
An importer does not infer authenticated individual votes from aggregate scores.
The initial jbovlaste import lacks change history. Lensisku history does not retroactively reconstruct it.

Legacy text first receives a literal rendering. Conversion can add attributed place annotations under the explicit process below.
A later reviewed structured version is a new definition with the imported publication as its parent.
The original body remains readable, including ambiguous component-place expressions and unresolved TeX.
Import reproducibility requires the same source digest, extraction version, importer identity, and preserved event envelopes.
An import journal maps each source locator and extracted content digest to its event ID and original envelope.

Different journals can produce distinct publications for the same source row. Neither publication gains authority from that duplication.
A repeat run reuses its prior envelopes instead of minting fresh duplicate publications.
If the ledger is lost, rebuild it from retained source evidence and publication envelopes before another import.
Lost envelopes can prevent exact reconstruction. Import-sync reports that duplication risk instead of claiming a repeatable import.

### Repeat imports and source reconciliation

Lensisku remains an independent source with ongoing contributions. Importing is a repeatable batch process, not a one-time migration.
The importer retains a ledger keyed by canonical source origin and numeric definition ID.
Each observation records its source snapshot, field coverage, source revision identifier when available, lexical digest, and associated jvc publication.
A ledger entry is import tooling state. It never changes a signed publication in place.

The lexical-v1 digest covers word, language, text, notes, etymology, classification, labels, glosses, place_keywords, place_keyword_indices, official_rafsi, and experimental_rafsi.
Its input is a canonical object with exactly those fields. Values preserve source content through the extraction recipe.
Each value is either `{"known":value}` or `{"unknown":true}`. Missing source fields never become empty strings or arrays.

Text, notes, and etymology preserve exact source strings and known null values. The extraction version defines source-specific classification and label mappings.
Glosses and place_keywords contain objects with exactly word and meaning. Meaning is a nullable source string. Sort by unsigned canonical UTF-8 bytes.

Place_keyword_indices contains objects with exactly place, word, and meaning. Place is the known positive source index.
Sort indexed keywords numerically by place, then by unsigned canonical UTF-8 bytes. Preserve duplicate keyword records in both forms.
SQL extraction produces both unindexed place_keywords and indexed place_keyword_indices. API extraction leaves place_keyword_indices unknown when the endpoint omits indices.

Thus two captures can compare their words without inventing index agreement. Older SQL evidence never silently fills a newer capture's unknown indices.
Each rafsi field contains a sorted array of distinct source tokens. Split source strings on ASCII space, tab, CR, LF, form feed, and vertical tab.

Sort tokens by unsigned UTF-8 bytes. Preserve unexpected non-ASCII whitespace inside tokens and report it for review. Keep both source authority fields separate.
An endpoint that does not fetch a field supplies unknown, even when its response uses null. The extraction recipe names that endpoint behavior.
The digest excludes votes, ranking scores, timestamps, display-name changes, and cache fields.

An attribution correction remains separately reported provenance. It never invents a new lexical edit.

Identical coverage and lexical digests reuse the ledger's associated publication envelope, except for a deliberate enriched extraction.
With different coverage, compare every jointly known field. Agreement means no observed lexical change, not proof that omitted fields stayed unchanged.
A poorer capture cannot erase richer historical evidence. Newly exposed fields enter the source archive as enrichment.
A deliberate enriched extraction can create a new imported revision, labeled enrichment rather than a historical author edit.

Changing extraction software alone does not automatically republish every definition.
Record the operator’s choice and the SHA-256 digest of the exact UTF-8 notice, without a final newline, in the archived manifest.
The choice alone never creates a revision, even under the enrichment rule. Reuse the existing publication and tell the operator that its rights have not changed.
When the importer completes an enrichment, it updates the local ledger's reuse association for the source origin, record ID, coverage, and lexical digest.
Later ordinary batches reuse that associated publication, even when their routine extraction software version differs.
The ledger retains older observations and publications.
If ledger recovery finds ambiguous reuse associations, require explicit selection. Never choose by timestamp or hash order.
The reuse association is local importer state, not view adoption.
The view publisher explicitly selects the new publication under the existing import-selection rules.
A changed known lexical value creates a revision unless the importer reuses an identical earlier publication.
Use the preceding known publication with the same source identity, word ID, and definition language as parent. A stress change alone keeps the same word ID.
If no parent qualifies, cite the prior publication as a source when one exists.
A source reversion can reuse a prior identical publication and its existing judgments. The ledger records the new observation separately.

A current import selection contains at most one definition publication per source definition ID for each selected importer.
This rule spans all selection chunks for that source and importer continuity group. Eligibility still requires each entry's direct importer-key match.
If two or more distinct definition event IDs match entries for the same source, importer continuity group and source definition ID, selection is undecided for all of them. Check this before applying the pair gates.

Different importers can offer competing extractions. The UI exposes their shared source identity rather than counting them as independent source authors.
Updating a view explicitly changes its selected IDs. Previous views and imported publications remain available for historical inspection.
New batch publications never enter a view merely because an already known importer signed them.

Poll the source changes feed as an accelerator and periodically compare full captures.
The audited feed omits officialdata and mirrored MediaWiki revisions. Ordinary dictionary listings omit wiki type 16.
Neither supplies reliable deletion history. Offset pagination also lacks a transaction across pages.

The importer overlaps scans, deduplicates IDs, and reports capture gaps. It never treats one absent row as authenticated deletion.
An explicit source-missing observation does not deprecate the imported definition. A view publisher decides its own current selection.
Import every relevant definition, including low or negative scores. Do not reuse an exporter mode that chooses only one definition per word.

### Placeholder conversion during import

Lensisku uses x_1 and related TeX-like notation, not the circled-number convention proposed for this editor.
The importer first preserves the exact source text in legacy.original and produces a literal readable body.
A deterministic conversion pass recognizes a versioned set of explicit x-place forms, including x_1, x_{1}, and their supported math delimiters.
It never assigns place order from the appearance order of component variables such as g_1 or m_4.
Foreign quotations, component equivalences, nested relations, and ambiguous math remain literal unless an explicit mapping resolves them.

The `explicit-x-places-v8` recipe annotates only the main definition text.
It recognizes lowercase `x_N` and `x_{N}`, where N uses ASCII digits without leading zeros and ranges from 1 through 65,535.
Supported matching delimiters are `$...$`, `$$...$$`, `\(...\)`, and `\[...\]`.
A delimited expression must contain one supported form, with optional surrounding whitespace.
A converted span includes its math delimiters and their internal whitespace.
An extra `$`, `\)`, or `\]` immediately after a supported form keeps that form and closer literal.

Adjacent letters, digits, underscores, braces, or exponent notation prevent a conversion within a larger expression.
Finished delimited forms allow adjacent letters or combining marks from Han, Hiragana, Katakana, and Hangul, using Unicode Script_Extensions.
These scripts and CJK punctuation need no separating spaces. Other scripts retain the letter and combining-mark boundaries.
Digits and structural boundaries still apply to every script.

Component variables and undelimited forms inside ordinary brackets remain literal.
Finished delimited forms can convert inside gloss parentheses or square brackets. The brackets stay text.
An unmatched closing bracket does not block later finished delimited forms.

The operator guard holds a form literal beside Unicode math symbols, `*`, `/`, `^`, `·`, `:`, or bare TeX commands.
Unicode dashes before a form remain operator guards.
After a finished delimited form, a dash can introduce a prose gloss or suffix.
After that dash, a dollar sign, backslash, opening bracket, digit, math symbol, or dash keeps the form literal.
The extra operators `*`, `/`, `^`, `·`, and `:` also keep the form literal after a dash.
A single letter with optional combining marks and numbers, or a component variable, also keeps it literal.

Undelimited forms retain the dash guard on both sides.
The guards also recognize neighboring operators across ordinary brackets and an adjacent function-call opening.
The guard examines neighboring operators and whitespace. It does not detect every mathematical expression.

The quote guards recognize paired straight or typographic double quotes, guillemets, and single or repeated backticks.
Repeated backticks also accept the TeX double-apostrophe closer.

The guards recognize lowercase Lojban `lu` and `lo'u` quotation markers.
Marker boundaries exclude ASCII letters, digits, underscores, and apostrophes. A period can mark a boundary.
Thus `lu'e`, `lu'a`, and `lu'o` do not open quotations.

A `lu` guard tracks nested `lu` and unquoted `li'u` markers. A `zo` token cannot close that quotation.
Supported text, code, and math units remain opaque during the boundary scan.

A `lo'u` guard ends at the first unprotected `le'u`. Neither an inner `lo'u` nor an inner `lu` protects that closer.
A `zo` token protects its payload inside either guard.
Inside either guard, `zoi` or `la'o` leaves the uncertain remainder literal, with a warning.
Inside `lu`, an inner `lo'u` takes the same conservative path. A missing closing marker also takes that path.

Outside quotations, short parenthetical marker mentions do not open quotes.
These mentions contain marker names, optional `quote` or `quotation` labels, and `or` or `and` marker lists, within 120 characters.
Their parentheses must match.
Examples include `(lu; quote)`, `(zoi)`, `(zoi quote)`, and `(lo'u or zoi)`.
Other ambiguous mentions retain the quotation guard.

Single quoted forms also remain literal when their quotes do not belong to adjacent words.
A `zo` quotation keeps its next token literal.
An ASCII-started token continues through non-CJK letters, combining marks, numbers, underscores, and apostrophes.
CJK characters and other punctuation end that token. Other payloads keep the non-whitespace token rule.
After `zoi` or `la'o`, the rest stays literal because the recipe does not parse their delimiters.

The recipe leaves notes, etymology, examples, and source history literal.
It records recognized unresolved patterns and their counts in signed conversion warnings.
Pattern labels use at most 80 Unicode scalars. Full original strings remain available.
Its annotations remain unreviewed importer claims.

A conservative mapping can declare observed indices in a context frame without claiming a fixed final arity.
A fixed frame requires evidence that the declared list is complete. The importer records that evidence or its review decision.
Every converted span records its source field, Unicode-scalar start and end offsets, and target place index.
Offsets use a half-open interval in the exact decoded source string. They never refer to rendered HTML or normalized text.

The original strings remain available even when the readable body uses compact integer references.

An optional model-assisted batch can propose mappings for the whole corpus, subject to operator budget and provider configuration.
It does not publish changes, assert historical author approval, or convert uncertain mappings silently.
Reviewers can accept mappings in batches with source and rendered comparisons. Failed or uncertain rows remain readable literal definitions.
A structured import records its conversion method, tool version, reviewed state, and unresolved warnings.

The importer signs that extraction claim. The legacy author never acquires responsibility for a model's inferred annotation.

### Linking a Lensisku account

An account link associates a signing identity with a source account.
It does not replace key-based login, key backup, or succession. Lensisku is not required for later dictionary use.
An accepted link grants author controls over that account's imported definitions when the selected view enables account_authority.
Those controls permit retirement and restoration through import.status. Revision still creates a new native publication and never edits an imported body in place.

A linked person can find their old contributions and publish native revisions with those imports as parents.
The interface can label these as revisions by the linked source author. It never relabels the original importer signature.

An account.set clear action contains exactly kind, origin, account, and value.
A claim action also requires previous and carry. Previous is null or an account.set claim event ID for the same origin and account.
Carry is the sorted history frontier defined below. These fields belong to the signed action, not its optional description body.

Origin is a canonical HTTPS origin with no path, credentials, query, or fragment. Account is the positive numeric Lensisku user ID.
Value is claim or clear. The register key is actor, origin, and account.

Content is null or an object with exactly username and note. Username is a nullable nonauthoritative lookup string. Note is rich text.
The numeric ID and origin establish source identity. Usernames and profile URLs can change.

The claimant places exactly one ASCII line in Personal info: `jvc-identity: jve1:<64 lowercase hexadecimal digits>`.
That ID names the exact signed claim event. The event identifies the account, and the fetched account identifies the event.
A signature alone does not prove placement in the profile. An observer must fetch the field from the configured Lensisku API origin.

It compares the returned numeric ID with the claimed ID. It examines the API string rather than rendered HTML.
Multiple identity markers produce a conflict. A marker copied to another account cannot satisfy the numeric-ID comparison.
For marker detection only, replace CRLF and lone CR with LF, then split on LF. The field hash retains the original bytes.

A valid line equals the marker prefix, one ASCII space, `jve1:`, and 64 lowercase hexadecimal digits. It contains no other characters.
The identity prefix is `jvc-identity:`. The definition prefix is `jvc-definition:`.
Any other line containing the identity prefix makes a profile observation conflict. Any other line containing the definition prefix sends that definition to review.

An account.observe action contains exactly kind, origin, account, claim, and result. Origin and account identify the fetched source profile.
Their types match account.set. Result is present, absent, conflict, or unreachable. Its register key is observer actor, source origin, and numeric account.

Present names the one valid identity marker actually found in that profile. Claim contains its event ID, regardless of whose claim prompted the fetch.
Before signing present, the observer retrieves and retains that claim and every claim record in its previous chain.
It authenticates their event signatures and makes these records available with its observation evidence.
If a required claim record cannot be retrieved, the observation result is unreachable. It cannot create a certificate for a phantom claim.

Either retrieval failure uses null claim and field_hash, with an empty markers array.
This witness duty does not require complete carried status history. Receivers still expose pending claims when their own copies lack retained evidence.
Absent means that no identity marker exists. Conflict means several markers or a malformed marker line. Unreachable means that source-profile or required claim-record retrieval failed.

For absent, conflict, and unreachable, claim is null. Testing a stranger's claim never reports absent while the real author's valid marker remains present.
Its replaceable value includes both claim and result. Different concurrent claim IDs conflict even when both results say present.
Its required body contains origin, account, username, field_hash, markers, method, and observed_at.

Origin and account repeat the action values. Username is the fetched lookup name or null. Field_hash hashes the exact Personal info UTF-8 bytes.
Field_hash is null only for unreachable. Markers is the sorted list of distinct marker event IDs, without discarding duplicate occurrences during conflict detection.

Present requires markers to contain exactly claim. Absent and unreachable require an empty markers array. Conflict can include any parsed valid marker IDs.
Method is lensisku-public-profile-v1. Observed_at uses `YYYY-MM-DDTHH:mm:ssZ`, with valid Gregorian dates and seconds from 00 through 59.

It is informational, not causal authority. Other protocol fields described as UTC timestamps use this same format.
A present observation describes profile content and attests to retained claim records. It does not prove the claim chain's semantic validity. Binding acceptance additionally requires a signed account.set claim for the same origin and account.

A missing claim keeps that binding unresolved. A marker referencing another account cannot establish authority. An unreachable fetch proves neither absence nor revocation.
The observer chooses its configured source lookup. Caller-supplied usernames remain hints and never determine the observation result.

A failed hint cannot replace a known numeric-account locator or alone produce a negative observation. A returned numeric ID must match the requested account.

The view contains account_witnesses, a sorted list of identity keys independent of its linguistic roots and heeds.
The list contains at most 64 keys. Multiple keys in one accepted continuity group count as one witness.
An empty witness set supplies no current or historical certificates.
A view with account_authority true must name at least one witness. Otherwise its view body is invalid.

A witness must explicitly sign an observation. A service cannot fabricate another user's observation using an automatic browser action.
A reader can also use an unsigned local observation in a separately labeled account-linking preference. It never becomes a public signature through synchronization.
The controller calculation below uses certified periods and signed observation history. It never relies on a locally remembered successful lookup.

A failed fetch does not erase earlier positive evidence. The interface shows its age and the latest retrieval outcome separately.
An unobserved claim grants no controls. Current author commands also require retained signer authority and an effective matching account claim.
A witness with incomplete history cannot supply current certificate evidence. Missing evidence is not proof that earlier imported status was active.

Different views can choose different witnesses. No source account service becomes a global identity authority.
A silent or dishonest witness can delay certification. The view publisher can change the witness set through a visible policy update.
The new witness set needs observations for the claims it accepts. The availability guard below prevents an unnoticed active fallback during that change.

An old clear or disputed claim does not erase historical association records.
A Lensisku account takeover can change future observations. It cannot recover a jvc key or rewrite prior signed publications.
Multiple currently accepted jvc identities for one source account are a conflict, without automatic identity merging or authority transfer.
Organizations and shared source accounts require the same visible treatment. Account control never proves a unique human or historical personal authorship.

### Author controls over imported definitions

The selected view's account_authority flag enables these controls. A false value leaves imports active and labels ignored status actions.
The reference view enables controls. It contains no automatic exemption for official or shared source accounts.
Readers can choose another view. Disabling authority is an explicit policy change, not an unnoticed account transition.

A controller period is one signed source-account claim.
A claim's previous field names the period whose status it adopts. Its carry field fixes the history adopted from that period.
The chain follows previous fields to a claim with null previous. Every claim identifies the same origin and numeric account.

A missing chain element makes the inherited state unavailable. A cycle or malformed chain is invalid and grants no control.
An unobserved stranger claim never changes an account's controller or status.

#### Witness evidence and controller selection

A certificate consists of present observations from every selected witness group for one claim.
The observations name that exact claim, origin, and numeric account. Their bodies must pass the account.observe rules.
Each observation needs a complete, retained witness history. Accepted witness succession follows section 6.

An observation can precede later observations. A certificate is evidence of observed control, not a trusted date or proof of continuing access.
The evaluator derives certificates from signed records. It does not need a separate certificate object or a server's remembered acceptance flag.

A certified period has a certificate under the current view's witness set.
A present, structurally valid signed claim chain makes that period eligible. A pending certified claim remains a selection candidate.
A missing claim or chain does not remove its positive observations from selection. A proven malformed or cyclic chain grants no control.

A pending selected chain yields unavailable status with reason claim_pending. Never substitute an older controller for that missing input.
The claim signer identifies its controller. A later loss of signer authority can disable commands without erasing recorded status.

A historical certificate uses the witness set of the current view or an ancestral view.
Its observations need authentic signatures and structurally matching witness succession links. Later lifecycle exclusions do not erase this historical evidence.
It does not grant current command authority. Only retained witness histories supply current certificates.
A period is closed when a historical certificate names a structurally valid descendant whose previous chain contains that period.

Closure survives witness replacement and later witness compromise. An old marker cannot reopen a closed period. A return requires a fresh claim ID.
A missing historically certified claim or chain prevents ruling out closure and makes controller selection unavailable until it resolves.
A proven invalid claim does not close another period. Its historical certificate still prevents an active fallback when no controller exists.

For each current witness group, retain its present observations of certified, nonclosed periods for this account.
Take the causally maximal observations in that retained set. Distinct claims at those maxima give that witness several contributions.
Several maxima for the same claim count once. A witness with no retained observation contributes none.
Absent, conflict, and unreachable observations remain visible but do not erase earlier positive evidence or reopen a closed period.

Marker removal does not revoke a completed account link. A signed clear stops new commands but preserves earlier decisions and selection evidence.
A fresh certified claim can establish a new controller period.

One controller exists when every witness contributes the same single eligible claim.
Otherwise, the contributed claims form the candidate controller set. Several candidates mean a controller dispute.
A selected pending or proven-invalid claim makes selection unavailable. A proven-invalid candidate uses reason binding_unavailable. Its ID and known contributions remain visible as evidence, not command authority.

A dispute grants no automatic author controls. It never resolves through observation dates, event IDs, or arrival order.
For display, the evaluator retains each witness's contribution and its evidence.

Without current candidates, any historical certificate supplies an availability guard. Imported status is unavailable and never defaults to active.
The guard applies to the whole source account, including targets without a known status action.
Without a selected period chain, absence of a target action cannot establish an agreed active baseline.
A historical certificate cannot install a current controller. Its signed evidence can establish closure as defined above.

Without any current or historical certificate, imported definitions keep their initial active status. Unsupported claims alone cannot trigger the guard.
Missing selected policy ancestry makes this distinction unavailable. A parentless view explicitly discards older policy history and previews that effect.
After replacing witnesses, obtain fresh observations before expecting author controls under the new set.

A compromised historical witness set can force closure or unavailable status. It cannot install a controller under a different current witness set.
Recovery uses a fresh certified claim, or an explicit parentless policy reset. Neither recovery happens automatically.

An evaluated account owns its witness evidence. The evidence includes current maximal observations, selected current observations, and certificates under current or historical policies.
A derived status can refer to this evidence by canonical HTTPS origin and account number. A reference applies only to the evaluation's snapshot and view.
A disabled account authority policy leaves this evidence available when the account row exists. The exported status still records whether the account authority pass applies.

#### Claim boundaries and inherited history

Carry contains at most 64 distinct event IDs, sorted lexicographically. A null previous requires an empty carry.
A non-null previous requires at least one carry event. Every carry head belongs to that previous claim's signer or a structurally linked successor.
The head's history must include the previous claim through the closure rules below.
Carry heads can be any own events, including the previous claim itself.

If that claim has no later own events, carry containing only its ID is sufficient.
Only the signer controls ordinary own-history merges. More than 64 device branches require merges before handover.
The client never silently truncates a carry frontier.

The carry closure includes its heads and their own predecessors.
It also follows an identity.accept reference to its matching, correctly signed identity.transfer and that transfer's predecessors.
Both lifecycle events must name the matching keys and transfer. This traversal uses signed structural links, not current continuity acceptance.
Definition parents, account previous fields, witness references, and arbitrary foreign references do not expand this closure.
The account chain separately supplies inheritance from older periods.

Future records cannot enter an existing closure. A missing committed record remains a dependency rather than an empty history.

For a closed period P, use only import.status records naming P that occur inside the carry closure of the next claim in the evaluated chain.
Each candidate chain uses its own next claim during a dispute.
Each record needs valid action syntax, a valid signature, and a signer connected structurally to P's signing key within the committed history.
Its target must match P's numeric source account through the imported publication's source-id evidence.
The status record must follow P through the same own-history and matching acceptance links.
The successor's signed claim adopts these status decisions under its own source-account authority.

Later compromise notices, missing uncommitted branches, and new claims by former signers cannot change that adopted set.
This independent adoption does not transfer their keys, trust, or endorsements.

For each target, examine periods from newest to oldest.
The first period with status actions for that target supplies its status under the within-period rule below.
If a reached carry closure is incomplete, the status is unavailable. Never skip it and choose an older value.
If a newer period already resolves that target, unrelated missing older carry data does not reopen it.
If every reached period is complete and has no action for the target, its status is active.

The ordinary handover preserves all known history. The preview shows every changed or unresolved status before signing.
Choosing an earlier head omits later work. Choosing null previous explicitly initializes or resets the status history for this account.
A reset requires a fresh certified claim and an explicit preview. It is never the automatic response to missing evidence.

The current controller can adopt omitted work through a new import.status action with the intended value.

#### Status records and current commands

An import.status action contains exactly kind, target, claim, and value.
Target is the exact imported definition event ID. Claim is its controller-period claim ID. Value is active or deprecated.
Content is null or an explanation body. Explanations can cite omitted or superseded actions without giving them replacement authority.

Only numeric source-id attribution grants these controls. A username match or importer signature grants none.
The action must follow its claim through own predecessors and matching transfer-and-acceptance links.

Within one period, causal order removes earlier status actions for the same target.
Concurrent equal values count once. Concurrent different values produce conflicted status.
A later action that follows both branches resolves the conflict. No cross-period replaces field exists.
For carried periods, this order uses the signed structural links inside the carry closure.

For an open candidate period, consider structurally authentic actions from its signer and structurally linked successors.
Imported authority starts independently at that claim's signing key. It follows accepted downstream succession under section 6.
Earlier continuity ancestors do not supply or suspend this independent source-account authority.
Their uncommitted gaps, account actions, and compromise notices do not affect it. General inherited influence still follows section 6.

An accepted transfer limits the earlier key's status actions to strict causal ancestors of that transfer.
Other actions from that earlier key have no effect, including no uncertainty. Contested succession still follows section 6.
The account register for that origin and account must uniquely select the matching claim in the action's strict causal past.
That past follows own predecessors and matching transfer-and-acceptance links, without filtering by later lifecycle acceptance.
Concurrent clear or different-claim maxima in that past make the command unauthorized.

For that same source account, a clear or different claim removes permission when it follows the matching claim and precedes the status action. Those unauthorized actions have no effect and cannot create uncertainty.
Earlier and concurrent status actions keep their effect when a later clear or different claim appears.
New UI commands require the currently effective matching claim. A clear does not remove a period from certificate selection.
These claim-permission rules also apply inside carried history, using its structural links rather than later lifecycle acceptance.

Construct the remaining status frontier before applying compromise exclusions.
This prevents a compromise-excluded later retirement from exposing an older active action.
Every remaining maximum needs retained section 6 authority rooted at the period's signing key.
If a maximum loses that authority through compromise or contested downstream continuity, the target's status is uncertain.
An unrelated signer cannot create such a maximum.
A missing own-history dependency within the open period makes every target of that account unavailable until authority and ordering can be established.

An older carried period can remain incomplete when a complete newer period already resolves the target, as stated above.
Former-period actions outside the carry are discarded before this calculation. Their gaps, replacements, and signatures cannot suspend the current period.

For one controller, use that period's result. New UI commands require that controller's retained key authority and an effective account claim.
During a controller dispute, compute the result for each candidate period independently.
If every candidate supplies the same complete active or deprecated value, preserve that value and expose the dispute separately.
Different complete values produce conflicted status. Any missing candidate result makes the target unavailable.

Any uncertain candidate result makes the target uncertain unless a required result is unavailable.
The client disables author controls during a dispute. Signed records remain admissible, because signatures cannot establish their order relative to other keys' observations.
No rule freezes a server-local value at the instant a dispute begins.

Uncertain, conflicted, and unavailable definitions receive no ordinary ranking score. Their judgments remain stored.
Section 5 determines pair eligibility. A deprecated definition's judgments contribute zero until restoration.
Controls apply to exact publication IDs. A future imported revision starts active unless that exact ID has status history, subject to the account-control availability rules.

A source reversion that reuses an existing publication ID also reuses its status.
Native revisions remain new signed publications. They receive no automatic transfer of endorsements.

A source-account takeover can gain these controls after the selected witnesses certify the replacement claim.
The linking preview states the affected count, the adopted history, and the witness policy.
Removing the external marker alone does not undo an accepted claim. A failed fetch does not remove its positive evidence.
General identity succession within one account period retains the section 6 exposure to a later old-key compromise.

A fresh claim with carry independently adopts imported status. It does not independently inherit editorial influence or native publication authority.

The evaluator applies explicit resource limits to chains and closures. Exceeding a limit produces resource-unavailable, never a truncated active result.

A derived export keeps each target's frontier, status, reasons, and deciding claim on that publication. It writes the shared witness evidence in the referenced account row.
The export includes the reference only when that row exists in the same snapshot and view. A reader must resolve the reference within that scope.
The signed source attribution remains independent of the derived reference.

### Cross-post markers and management

Lensisku notes can contain one ASCII line: `jvc-definition: jve1:<64 lowercase hexadecimal digits>`.
The ID names an exact native revision. There is no implied stable family ID or automatic latest-revision pointer.
A marker is a discovery hint. Copying it alone cannot suppress imports or establish ownership.

A bridge.set action contains exactly kind, origin, source_definition, target, and value.
Origin is the source HTTPS origin. Source_definition is its positive numeric definition ID. Target is an exact native definition event ID.

Value is managed or clear. The register key is actor, origin, and source_definition. Content is null or an explanation body.
A suspended or incomplete acting group cannot establish current management.
The acting group must control the target publication through its original signature or accepted succession. Otherwise the bridge action is inert.

The external source author's numeric account must have an accepted link to that group before an importer treats the bridge as established.
The numeric authorship association must have source-id evidence. Username resolution alone cannot establish management, even after a successful account link.
The target and source must agree on word and definition language. A mutable username alone cannot establish the source author.

The account link supplies source-author evidence. Imported status and future import management remain separate actions, even when the same account authorizes both.

Managed means that the author takes responsibility for keeping this external entry represented through jvc publications.
The importer skips new dictionary publications for an established managed row whose sole marker names the effective bridge target.
It still archives the raw source and records changed content as a source-divergence notice. Existing imported publications remain untouched.
This is an explicit opt-out from future automatic import of that row. It is not a claim that every later external edit matches jvc.

The management preview states that edits made only in Lensisku will not become jvc definitions automatically while this link remains active.
This includes edits by other Lensisku contributors. A source-account takeover can establish management until later observations remove the accepted binding.
The preview discloses that risk. The batch report and linked author's dashboard expose source-divergence notices.

A clear resumes ordinary imports for future batches. It does not retroactively mint publications for every skipped observation.

Without an established link, matching content can suggest a duplicate but cannot merge author identities or move judgments.
Missing targets, several markers, ownership conflicts, invalid signatures, or unavailable account evidence enter the batch review list.
The importer preserves those source rows and normally imports them unless the operator explicitly defers the affected rows.
A syntactically valid marker alone never authorizes silent exclusion.
A source word or language change suspends management until a matching new declaration exists.

A new jvc revision needs an updated bridge declaration and external marker. Ancestor links alone never authorize skipping an unrelated external revision.

## 12. Required low-level tools

The first implementation provides one shared core for browser, Node server, and CLI use.
The CLI command is jvc, with one letter for each rafsi in jbovlacku.
It covers canonicalization, signature acceptance, causal state, structured content, continuity, scopes, and ranking bounds.
A separate implementation supplies interoperability tests. No implementation's undocumented behavior overrides this specification.

The target CLI exposes these commands:

| Command | Required behavior |
| --- | --- |
| `jvc validate PATH` | Inspect a snapshot and report encoding, signature, dependency, content, and policy outcomes separately. |
| `jvc merge LEFT RIGHT --output PATH` | Union accepted event sets and retained bodies, then regenerate the snapshot. |
| `jvc import-lensisku SOURCE --manifest PATH` | Produce an attributed import proposal and source manifest. Signing is a separate explicit step. |
| `jvc export PATH --format jsonl` | Produce canonical records with inline bodies and their manifest. |
| `jvc export PATH --format dictionary --view EVENT` | Produce a readable derived stream with the source snapshot and selected view. It is not signed evidence. |
| `jvc inspect EVENT` | Explain signature, causal predecessors, body availability, and effective state. |
| `jvc rank PATH --view EVENT` | Produce weights, judgment components, intervals, and calculation metadata. |
| `jvc retain PATH --policy FILE` | Apply operator refusal policy to a new output snapshot. It never claims physical purge of old copies. |
| `jvc handover --identity KEY --output PATH` | Prepare both transfer signatures, persist their complete bundle, and reuse it on retries. |
| `jvc serve --data PATH` | Run the Node server with a local data directory. |
| `jvc import-sync SOURCE --ledger PATH` | Prepare a repeat import batch with explicit additions, revisions, omissions, and conflicts. |
| `jvc sign FILE --identity KEY` | Sign a prepared event with a local key or an explicitly configured local SSH signer. |

These are target interface requirements. The [implemented scope](implemented-scope.md) identifies commands available in the prototype.
Ordinary sign rejects lifecycle events and directs the user to the dedicated handover or compromise flow.
Handover stores both events and the new encrypted key before it releases either event for upload.
Before signing, it searches configured peers and local history for existing transfer or acceptance records. Retries never mint replacement nonces.

The preview warns that unseen concurrent old-key branches lose ordinary authority after the terminal transfer.
Tools default to read-only inspection unless their command names an output or an explicit signing action.
A validator exit result distinguishes invalid objects, incomplete dependencies, and a complete accepted snapshot.
Machine reports contain stable codes, event IDs, and field paths. Human messages describe the next useful action.

## 13. Conformance requirements

Implementation starts with shared fixtures for these cases:

1. Canonical JSON, duplicate keys, Unicode boundaries, malformed base64, and SSHSIG domain substitution.
2. Valid Ed25519 examples and rejected noncanonical, low-order, and mixed-order points.
3. Two concurrent additions to the same JSONL carrier, merged without changing either author signature.
4. A later opinion, concurrent opposite opinions, agreeing branches, and an explicit resolution.
5. A missing body, missing predecessor, invalid action, withheld event, and independent unaffected branches.
6. Transfer acceptance, concurrent old-key activity, two transfers, recipient forks, and compromise intersections.
7. Repeated place markers, nonsequential text order, literal circled numbers, variable arity, and cmavo operands.
8. Legacy component variables and unassigned place glosses without fabricated indices.
9. Scope overlap, narrow clear, shun blocking, independent routes, and no redistribution after local exclusion.
10. Cycles, proxy return attempts, root changes, and exact ranking inside certified intervals.
11. Withdrawn definitions, restored judgments, absent candidates, and competing rafsi without a certified winner.
12. Rewritten Git carrier history and refused-body synchronization without false authenticated deletion.
13. Inline body filling, repeated body hashes, refusal precedence, and matching manifests across independent Node servers.
14. Compact text and integer nodes, contextual frame references, literal numerals, and visible handling of bidirectional controls.
15. Rational generation scores, optional nonalgorithmic evidence, non-top selections, and inconsistent formation claims.
16. Account-marker copying, absent witnesses, conflicting bindings, and management declarations from unrelated authors.
17. Repeat import, incomplete field coverage, source reversions, changed extraction, and copied or stale notes markers.
18. Model-profile drift, bad shared vectors, unavailable bodies, producer exclusion, and independent derived-data quotas.
19. Claimed-author retirement and restoration, source-id evidence, witness refresh, marker replacement, and unchanged importer signatures.
20. Carried status, stale former-key branches, missing committed history, concurrent status, and source-reversion status reuse.
21. Certified controller periods, witness-set changes without active fallback, explicit policy resets, and actual-marker observations after stranger-claim lookups.
22. Repeated A-to-B-to-A claims, historical marker reversal, former-key compromise after carry, and all cases in [handover-cases.md](handover-cases.md).
23. Omitted and explicit optional fields with equal interpreted values but unchanged, distinct body hashes and event IDs.
24. Nested defaults, duplicate type alternatives after defaults, required place declarations, missing variadic tails, and invalid present values.
25. Revisions that omit earlier notes without inheriting them, and imports that cannot omit required source evidence.
26. The virtual hashing vector above, identical outputs across Rust and WebAssembly, distinct base and conversion IDs, and no stored virtual events.
27. Required virtual descriptors for `jvv1:` judgments, forbidden descriptors for other targets, digest mismatches, and virtual bases rejected as dependencies.
28. Missing base envelopes that keep judgments pending, authentic missing bodies that keep scores unavailable, and invalid bases that make actions inert.
29. Fixed-frame limits, variadic required-prefix limits, context-frame gaps, null frames, and constructed-predicate frames without invented places.
    With explicit places 1 and 2, `minimum: 1` rejects `se`, while `minimum: 2` permits it without changing required places or the minimum.
30. One-pass permutation of every outer-frame node and complete moved annotations, with unchanged derivation indices, relation arities, literals, examples, and provenance.
31. Place `k` glosses that become top-level glosses, including an empty list without a fallback to the base glosses.
32. One virtual target and canonical score context through `te vecnu` and `tervecnu`, with separate IDs and explicit groups for competing short-rafsi bases.
33. Independent virtual blessings and curses, no inherited base reviews, zero author contribution, and source attribution without a claimed converted signature.
34. A newer base revision with new virtual targets, unchanged old judgments, and a reader notice that never silently changes the target.
35. Exact-base retirement and restoration, unavailable imported status, and inert attempts to control virtual status independently.
36. Source-author shuns and blocks that remove only the ordinary influence and routes, while independent reviewers and retained derived content remain eligible.
37. Imports before native definitions and reviewed-frame virtuals, then unreviewed-frame virtuals. Certified positive or negative score differences take precedence.
38. Full target ID order within each group and fixed slots for candidates with influential judgments or unresolved evidence.
39. The same starting order with or without a reviewer who lacks influence under this rule. Unavailable content stays out of the starting order.
40. Derived conversion indexes with mismatched base hashes or descriptors, incomplete morphology evidence, withheld bases, bounded enumeration, and explicit missing coverage.
41. Canonical converted spellings at the 256-byte bound and rejected longer forms, with readable bases and no false resource-unavailable result.
42. Exact virtual embedding inputs, independent target associations, permitted exact-input deduplication, and rejected base-vector reuse based only on provenance or semantic similarity.
43. Required nullable embedding-index fields, semantic projection versions, wrong descriptor and body bindings, duplicate targets, and sorting by full target ID.
44. Base-selection changes, retirement, withholding, restoration, and revised targets without moving old vector associations or judgments.
45. Bounded virtual-indexing jobs and explicit coverage counts that include eligible virtual targets without inventing coverage from unavailable source evidence.
46. Base-state mappings with inactive deprecated virtuals after active candidates, zero effective reviewers during deactivation, and no retired candidate in the starting order.
47. One semantic admission procedure for signed and virtual targets, with recomputed inputs and no invented virtual envelope or body.
48. Shared coverage objects with separate signed and virtual partitions, complete count arithmetic, and one count per base with indeterminate conversions.

The implementations must agree on logical state from the same fixtures. Their certified bounds must contain independently calculated exact small-graph scores.
Performance measurements must cover the imported dictionary and adversarial trust graphs. The design does not claim completed runtime benchmarks.
Before release, measure candidate-comparison coverage on stated synthetic verdict scenarios and realistic graph sizes.

Measure the specified complete-stage profile itself. Earlier prototype coverage cannot substitute for those results.
For equal completed stages, the relaxed first frontier gives wider intervals than a separately computed exact first frontier.
A later derived profile can budget exact frontier work separately, but it must not label that extra work as this reference calculation. Actor-pair coverage alone is insufficient.
If practical graphs produce unusably broad intervals, change a named calculation profile or propose a new ranking version openly.

Do not silently replace full transitivity with a depth cutoff during implementation.
Public launch must state the recovery policy for concentrated curator identities. Version 1 supports backup restoration, with no recovery after complete key loss.
That decision also accepts the stated theft and retired-key disruption risks. It does not promise a future recovery mechanism.

## 14. Normative sources and limits

Encoding follows [RFC 8785](https://www.rfc-editor.org/rfc/rfc8785) and [Ed25519](https://www.rfc-editor.org/rfc/rfc8032).
The signature container follows [OpenSSH SSHSIG](https://github.com/openssh/openssh-portable/blob/master/PROTOCOL.sshsig).
The selected profile pins version 1 and the fields in section 3. Upstream changes cannot silently change accepted bytes.
[Unicode normalization](https://www.unicode.org/reports/tr15/) explains why compatibility normalization cannot preserve circled-number notation.

Brismu distinguishes relations, propositions, and abstraction forms. It also states unresolved questions about several abstractors.
These distinctions support open annotations. They do not require Brismu's complete interpretation.
See its [abstractor discussion](https://brismu.systems/0-midju/8-abstractors.html) and [dictionary conventions](https://brismu.systems/vlaste.html).

The ranking coefficients define a reference calculation. They do not establish real contributor expertise or dictionary quality.
The [prototype plan](prototype-plan.md) defines implementation stages. The [handover cases](handover-cases.md) define required account-control outcomes.
