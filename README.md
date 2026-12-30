# Jbovlacku

Jbovlacku is a public beta of a Lojban dictionary where readers choose whose judgments guide the order of definitions. The formats of published records are fixed. The transfer editor, meaning search in the authoring wizard, and cross-posting to Lensisku are still missing.

## What Jbovlacku does

- Look up words and definitions, or download a language package to search offline. Browse recent submissions and compare revisions on word pages.
- Use the guided wizard or full editor to write definitions. Sign definitions, assignments of short forms called rafsi, and judgments with your own key.
- Read in the server's view, or use your own trust choices to rank definitions in your browser.
- Run a server that accepts signed records and can load signed imports with source evidence. The operator can turn on AI help for writing and meaning search.

The [implemented scope](docs/implemented-scope.md) lists current features, gaps, and measured limits.

## Local setup

The build needs Node.js 24 or newer, the pinned Rust toolchain, and `wasm-bindgen-cli` 0.2.105. The [development guide](docs/development.md) explains those tools and the local test commands. With the tools in place, run these commands from the repository root:

```sh
npm ci
npm run build
JVC_DATA_DIR="$PWD/.cache/node" npm run start:built
```

The standalone app listens at [http://127.0.0.1:8789](http://127.0.0.1:8789). A new data directory starts empty. Use disposable keys and test data for local tests. Stop the foreground process with Ctrl+C. The guide also covers browser development and container tests.

## Documentation

- [Implemented scope](docs/implemented-scope.md): current features, limits, and measurements.
- [Format specification](docs/format.md): target signed records, causal state, identities, imports, and ranking.
- [Frontend specification](docs/frontend.md): target browser behavior, server contracts, authoring, and optional inference.
- [Web UI design](docs/ui-design.md): target screens, visual rules, and publication flow.
- [AI prompts](prompts/README.md): public prompts, answer rules, and the correction loop for the optional AI actions.
- [Operator guide](docs/operator.md): how to run a public server.
- [Release checklist](docs/release-checklist.md): steps for operators and release checks for the project.
- [Handover cases](docs/handover-cases.md): required account-control outcomes.
- [Development guide](docs/development.md): local builds, tests, resource limits, and review requirements.
- [Dependency guide](docs/dependencies.md): resolved dependencies and distribution notices.
- [Agent instructions](AGENTS.md): rules for agents that work in this repository.

## Rights and release

The web app uses CC0 1.0 for the text that a person publishes through it (definitions, revisions, rafsi rationales, profiles, and report explanations). Records from other clients can have other terms. The web app shows the [CC0 notice](https://creativecommons.org/publicdomain/zero/1.0/) before signing, and publishing is explicit agreement without a separate box to tick. The [format specification](docs/format.md#remaining-body-fields) defines the `license` fields on definition bodies and the convention for imported source rights.

Under that target convention, imported Lensisku dictionary text keeps its public-domain source claim, its pinned notice evidence, and the attribution that the source gives. The author can be unknown. It does not become a historical CC0 submission. Existing signed imports stay unchanged. A contributor who revises imported text through the web app releases only their own contribution under CC0, and the revision keeps the source evidence. Imports whose rights are not established stay marked as unknown, and third-party images need their own rights evidence.

The [release checklist](docs/release-checklist.md) lists the decisions each operator makes before opening a public server.

## License

Copyright (C) 2026 Pavel Minaev

Jbovlacku software is licensed under the [GNU Affero General Public License, version 3](LICENSE) (`AGPL-3.0-only`). Submitted content is separate: text published through the web app (definitions, revisions, rafsi rationales, profiles, and report explanations) uses CC0 1.0, records from other clients can have other terms, and imported text keeps the terms of its source. Third-party components, ported morphology rules, test corpora, and bundled fonts keep their own licenses in the [third-party notices](docs/third-party-notices.md) and [morphology notices](packages/morphology/THIRD-PARTY-NOTICES.md).
