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

## What AI help can cost

When `JVC_AI_ENABLED=enabled` is set, the server enforces five spending limits and one concurrency limit across all paid provider calls.
Paid calls include editor AI assistance, query embeddings for meaning search, background index embeddings, and operator index runs.

| Scope | Window | Default | Configuration variable |
| --- | --- | --- | --- |
| Whole server | Any 30 days | 100 USD | `JVC_AI_MONTHLY_BUDGET_USD` |
| Whole server | Any 24 hours | 10 USD | `JVC_AI_DAILY_BUDGET_USD` |
| Whole server | Any hour | 7 USD | `JVC_AI_HOURLY_BUDGET_USD` |
| One client network | Any 24 hours | 2 USD | `JVC_AI_NETWORK_DAILY_BUDGET_USD` |
| One client network | Any hour | 1 USD | `JVC_AI_NETWORK_HOURLY_BUDGET_USD` |
| One client network | Running at the same time | 2 requests | Constant in the service |

Network limits count what a network already spent, including the settled answers of its running requests, while the server limits also count the full reservation of each running request.
The hourly server limit is 7 USD so that two large tasks of one author (2.52 USD each) and help with places for another author (1.80 USD) can run at the same time.
Two requests at the byte limits do not fit together, so the second one waits until the first ends, for at most two minutes.
When a limit is reached, only AI assistance and meaning search stop.
The page tells the reader or author when AI features will return.
Word search, dictionary reading, and record writes continue without change, and the editor works by hand.

The server runs up to four AI tasks at the same time (`JVC_AI_CONCURRENCY`), and as many embedding requests beside them.
Keep the default of four on a public server. With one or two places, one author with two running tasks makes all others wait for up to two minutes.

Set a separate spending limit for the API key in the provider console, under its API key or billing limit page.
The server calculates costs from its configured prices, and the provider limit still stops spending if those prices do not match.

Model and embedding prices are configuration variables (`JVC_AI_INPUT_PRICE`, `JVC_AI_OUTPUT_PRICE`, and `JVC_AI_EMBEDDING_INPUT_PRICE`).
If you change the model or route, update its prices before you enable AI assistance.
At the default prices, the largest request at the byte limits reserves 4.31 USD, below the 7 USD hourly server limit.
If you raise the prices, raise `JVC_AI_HOURLY_BUDGET_USD` in proportion, or large requests fail as too large.
From about 2.3 times the default prices, the largest request also passes the 10 USD limit for 24 hours, so raise `JVC_AI_DAILY_BUDGET_USD` too.
When the largest byte-limit reservation exceeds the smallest server limit, startup logs `ai_limit_small`.

Each call tells the provider to refuse a price above the configured one.
If the configured prices are too low, the provider refuses every AI request, so check them first when all requests fail.

A running request holds its full worst case. When it ends, only the answers that the server sent still count.
An answer counts its reported cost, or its own worst case if the provider reports no cost, for example after a cancel or a provider error.
A request that was running when the server process stopped counts its full worst case.
The server logs one `ai_budget` event with `"state":"reached"` when a server limit is reached and `"state":"resumed"` when calls resume.

The server saves all charges in `assistance-spending.sqlite` inside `JVC_DATA_DIR`.
The ledger keeps entries from the last 24 hours and one daily sum for each closed UTC day in the 30-day window.
The 30-day count survives a restart or crash, so include `assistance-spending.sqlite` when you back up the data directory.
