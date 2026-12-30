# Jbovlacku

Jbovlacku is a distributed Lojban dictionary. Contributors publish signed definitions, rafsi assignments, and editorial decisions, and readers choose which identities to heed. A rafsi is a short form used in compounds. Independent servers exchange records without a central editorial authority.

This repository holds an early local prototype, and it is not ready for public use. The specifications describe the full target product, and the prototype implements part of it. A public release needs a complete implementation, measured performance, and separate authorization. That restriction covers live dictionary contributions and public deployment. It does not restrict expressly authorized work on private GitHub issues and pull requests.

## What the prototype does

A shared Rust core implements canonical records, SSHSIG signatures, causal state, identity continuity, imported account controls, and exact ranking bounds. It builds both natively and to WebAssembly, so the server, the browser, and the native `jvc` command apply the same format rules.
The state export stores witness evidence once per account. An attributed publication refers to that evidence if the evaluation has a row for its account. The reference applies only to the snapshot and view of that evaluation.

The Node.js server stores records in local object files and SQLite. It admits signed records, issues receipts, evaluates snapshots, builds search packages, and serves the dictionary API. One transaction writes each accepted record and its snapshot version. Each signing key and each client network has a fair share of writes, and a writer that reaches a limit keeps its record for automatic retry. The operator can stop writes, refuse a key, or refuse a record body from a local policy file without a restart. The next restart removes refused bodies and their derived copies. The operator can also save the dictionary to one archive beside a running server and restore it offline to a new directory. A directory from an older build rebuilds its derived snapshot rows once at the first start. The `jvc` command reads, writes, validates, and merges dictionary carriers.

The server API can page through the accepted signed envelopes for one key and snapshot, including during evaluation.
The browser saves its current key's history as it reads each page. After an interruption, it resumes the load before it signs.

The browser app covers reading, contributing, and personal ranking:

- Anonymous lookup through server search or downloaded language packages, with Lojban morphology, compound cmavo matching, and glob and regular-expression patterns.
- Word pages that show every definition under the selected view, with revision comparisons, source evidence, rafsi pairs, and reviewer details. The judgment arrows sign the action that they show. If own history changes that action, the browser asks the reader to try again.
- The footer and an empty search link to recent submissions at `/recent`. That page lists new definitions, revisions, and rafsi claims in the order this server accepted them. A bulk load does not appear.
  Readers can filter the list to new words or definitions and revisions that others have yet to review.
- Local keys with encrypted backups, signed delivery with per-server receipts, and flows that hand a key over to a successor or mark it as compromised. If the browser cannot save a delivery result, the open tab keeps that exact result and retries only the local save. Within this tab, that recipient gets no new request until the save commits or a newer saved row supersedes the result. A validated acceptance needs no further POST to that recipient. Within this tab, automatic delivery honors Retry-After that the browser can read.
- A guided authoring wizard and a full editor with accessible rich-text fields, a lujvo builder, and a gismu generator.
- A personal view that ranks words in a Web Worker from the server's public ranking inputs and the reader's private trust choices.

The app checks every saved row before it uses a package for results or names it as a search source. A row with a different definition language, a malformed list, or claims beyond the saved package limits makes the package invalid.

The importer turns pinned Lensisku public detail captures and SQL dumps into signed proposals and keeps their source evidence. Optional AI assistance suggests types, components, places, glosses, and existing words, and it can run meaning search over embeddings. It is off by default, the server operator controls it, and the browser asks for consent before it sends draft text.

Some target features have no implementation yet. The transfer editor, wizard meaning search, and Lensisku cross-posting are among them. So are model-assisted import conversion, offline meaning search in the browser, and the full `jvc` command catalog. The measurements so far establish neither ranking performance on real community trust graphs nor a latency guarantee.

[Implemented scope](docs/implemented-scope.md) records the behavior of each area, its limits, and the current measurements.

## Local setup

The build needs Node.js 24 or newer, the pinned Rust toolchain, and `wasm-bindgen-cli` 0.2.105. The [development guide](docs/development.md) explains those tools and the local test commands. With the tools in place, run these commands from the repository root:

```sh
npm ci
npm run build
JVC_DATA_DIR="$PWD/.cache/node" npm run start:built
```

The standalone app listens at [http://127.0.0.1:8789](http://127.0.0.1:8789). A new data directory starts empty. Stop the foreground process with Ctrl+C. The guide also covers browser development and container tests. No command in this setup deploys a service.

## Documentation

- [Implemented scope](docs/implemented-scope.md): what the prototype does today, with its limits and measurements.
- [Format specification](docs/format.md): target signed records, causal state, identities, imports, and ranking.
- [Frontend specification](docs/frontend.md): target browser behavior, server contracts, authoring, and optional inference.
- [Web UI design](docs/ui-design.md): target screens, visual rules, and publication flow.
- [AI prompts](prompts/README.md): public prompts, answer rules, and the correction loop for the optional AI actions.
- [Prototype plan](docs/prototype-plan.md): required implementation stages and demonstrations.
- [Handover cases](docs/handover-cases.md): required account-control outcomes.
- [Development guide](docs/development.md): local builds, tests, resource limits, and review requirements.
- [Dependency guide](docs/dependencies.md): resolved dependencies and distribution notices.
- [Agent instructions](AGENTS.md): rules for agents that work in this repository.

## Rights and release

The web app uses CC0 1.0 for the text that a person publishes through it (definitions, revisions, rafsi rationales, profiles, and report explanations). Records from other clients can have other terms. The web app shows the [CC0 notice](https://creativecommons.org/publicdomain/zero/1.0/) before signing, and publishing is explicit agreement without a separate box to tick. The [format specification](docs/format.md#remaining-body-fields) defines the `license` fields on definition bodies and the convention for imported source rights.

Under that target convention, imported Lensisku dictionary text keeps its public-domain source claim, its pinned notice evidence, and the attribution that the source gives. The author can be unknown. It does not become a historical CC0 submission. Existing signed imports stay unchanged. A contributor who revises imported text through the web app releases only their own contribution under CC0, and the revision keeps the source evidence. Imports whose rights are not established stay marked as unknown, and third-party images need their own rights evidence.

A public launch must still state its trust roots, account witnesses, accepted imports, retention rules, and optional inference policies.

## License

Copyright (C) 2026 Pavel Minaev

Jbovlacku software is licensed under the [GNU Affero General Public License, version 3](LICENSE) (`AGPL-3.0-only`). Submitted content is separate: text published through the web app (definitions, revisions, rafsi rationales, profiles, and report explanations) uses CC0 1.0, records from other clients can have other terms, and imported text keeps the terms of its source. Third-party components, ported morphology rules, test corpora, and bundled fonts keep their own licenses in the [third-party notices](docs/third-party-notices.md) and [morphology notices](packages/morphology/THIRD-PARTY-NOTICES.md).
