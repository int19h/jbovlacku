# Operator guide

Use this guide to run a public Node server for the dictionary.
For local builds, tests, and development flags, use the [development guide](development.md).
No setting in this guide requires a specific hosting provider.

## The data directory

Keep the `JVC_DATA_DIR` directory on a persistent local disk.
The table below lists every file and subdirectory in `JVC_DATA_DIR` and what losing it causes.

| Path                                              | Content                                                                              | Result of loss                            |
| ------------------------------------------------- | ------------------------------------------------------------------------------------ | ----------------------------------------- |
| `coordinator.sqlite`                              | Accepted records, their order, receipts, and snapshots                               | Loss of the dictionary                    |
| `objects/`                                        | Signed envelopes, bodies, and import selections                                      | Loss of the dictionary                    |
| `loaded-view.json`                                | The selected view and the work budget that the loader recorded                       | Must be configured again by hand          |
| `assistance-spending.sqlite`                      | Spending records for AI assistance and embeddings                                    | The spending windows start again          |
| `semantic-vectors.sqlite`                         | The meaning-search vector index                                                      | Paid provider work to build it again      |
| `package-parts/`                                  | Derived search package parts. The server deletes unreferenced old parts              | Built again at the next start             |
| `evaluation-cache/`                               | Derived evaluated checkpoint state                                                   | A longer next start                       |
| `local-policy.json`                               | Private operator refusals and write-stop state                                       | Refused keys and bodies are allowed again |
| `restore.jvcbackup`, `restore.jvcbackup.done`     | A backup file for the next startup restore, and the same file after restore finishes | Nothing                                   |
| `.node-data-lock.sqlite`, `.node-data-lock.owner` | The active data lock. Never delete, copy over, or replace it while a process runs    | Nothing                                   |
| `indexes.sqlite`                                  | Unused legacy search database. Delete it when the server is stopped                  | Nothing                                   |
