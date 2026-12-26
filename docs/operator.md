# Operator guide

Use this guide to run a public Node server for the dictionary.
For local builds, tests, and development flags, use the [development guide](development.md).
No setting in this guide requires a specific hosting provider.

## The data directory

Keep the `JVC_DATA_DIR` directory on a persistent local disk.
The table below lists every file and subdirectory in `JVC_DATA_DIR` and what losing it causes.

| Path                         | Content                                                                           | Result of loss                       |
| ---------------------------- | --------------------------------------------------------------------------------- | ------------------------------------ |
| `coordinator.sqlite`         | Accepted records, their order, receipts, and snapshots                            | Loss of the dictionary               |
| `objects/`                   | Signed envelopes, bodies, and import selections                                   | Loss of the dictionary               |
| `loaded-view.json`           | The selected view and the work budget that the loader recorded                    | Must be configured again by hand     |
| `assistance-spending.sqlite` | Spending records for AI assistance and embeddings                                 | The spending windows start again     |
| `semantic-vectors.sqlite`    | The meaning-search vector index                                                   | Paid provider work to build it again |
| `package-parts/`             | Derived search package parts. The server deletes unreferenced old parts           | Built again at the next start        |
| `evaluation-cache/`          | Derived evaluated checkpoint state                                                | A longer next start                  |
| `.node-data-lock`            | The active data lock. Never delete, copy over, or replace it while a process runs | Nothing                              |
| `indexes.sqlite`             | Unused legacy search database. Delete it when the server is stopped               | Nothing                              |

## Source code and policy links

Jbovlacku software uses the GNU Affero General Public License, version 3 (`AGPL-3.0-only`).
Section 13 applies when you modify the software and run the service for users over a network.
You must give those users access to the Corresponding Source of the version that runs.

By default, `JVC_SOURCE_URL` is `https://github.com/int19h/jbovlacku`.
The server returns this address in `GET /api/v1/capabilities` as `source_url`.
The About page links to it under Source and notices, and the page footer links to that section.
If you run a modified version of Jbovlacku, set `JVC_SOURCE_URL` to the Corresponding Source for the running version.
The server build does not embed a Git commit hash automatically.
If you run an unmodified build from a specific commit or tag, you can set `JVC_SOURCE_URL` to that address.

Set `JVC_POLICY_URL` to the page that states your server admission policy.
Both `JVC_POLICY_URL` and `JVC_SOURCE_URL` require an absolute `https://` address without whitespace or embedded credentials, or startup fails.
