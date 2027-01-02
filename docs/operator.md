# Operator guide

Use this guide to run a public Node server for the dictionary.
For local builds, tests, and development flags, use the [development guide](development.md).
No setting in this guide requires a specific hosting provider.

## Import Lensisku text

Run `npm run build:core` to build the required Wasm files before you use the import commands.
Follow the [local import instructions](../packages/importer/README.md) for a pinned SQL dump or a new public capture. For a repeat, run `capture-cli.ts` against the retained proposal journal and use a new capture directory. If capture stops, rerun the same command in that directory. Sign offline from its `manifest.json` after the capture finishes.
Keep the importer seed file outside the proposal directory. Use the same seed file for SQL and every repeat.
To cite Lensisku’s public-domain notice, add `--lensisku-public-domain` for the exact Lensisku source.
The choice applies to new definitions and their notes, glosses, and etymology. Reused definitions keep their signed rights.
Keep the archive and journal with the source files. List scans can miss keyword changes within one second and bulk edits that leave timestamps unchanged. Use a separate `--refresh-id` flag for each known correction. Missing rows stay selected. The notice records the importer’s report and does not prove historical consent.
Both import commands propose `simple-routes-shun-v1` with `work` set to `200000`.
To adopt the proposal, follow [Load a signed proposal](../packages/importer/README.md#load-a-signed-proposal).
`load-cli.ts` saves the proposed view in `loaded-view.json`. At startup, `JVC_VIEW` overrides the saved view.

## First load and recovery on a host with one disk

Use this procedure when only the running service can reach the disk.
For example, on Render a [persistent disk](https://render.com/docs/disks) is unavailable to build commands and [one-off jobs](https://render.com/docs/one-off-jobs).

1. For a move, use the backup from [move steps 1–3](#move-the-dictionary).
   For an importer proposal, [load it locally](development.md#initial-lensisku-data).
   If the import has no `local-policy.json`, write `{"version":1,"writes":"stopped","refused_keys":[],"refused_bodies":[]}` there.
   Make a [backup](#save-the-dictionary-and-restore-it) of the import.
   After a loss use the latest verified backup instead.
   Keep the printed line separately.
   Save a copy of the current [policy](#stop-writes-or-refuse-one-key) as `policy` with writes stopped and both refusal lists intact.
2. If you have a paid meaning index, save it separately with its profile and route.
   After a loss use the saved copy.
   On the source, allow space for a second copy of the index.
   Use Node 24 in a writable directory where `vectors` does not exist.
   Run this command to omit free pages that can contain deleted text.
   If the command fails or stops early, discard the incomplete copy and repeat the command.
   ```sh
   node --input-type=module -e 'import {DatabaseSync} from "node:sqlite";
   const db=new DatabaseSync(process.argv[1],{readOnly:true});
   db.prepare("VACUUM INTO ?").run("vectors"); db.close()' "$JVC_DATA_DIR/semantic-vectors.sqlite"
   ```
3. Mount a writable disk at `/var/lib/jbovlacku` in the [container](development.md#container-package).
   Leave `JVC_ALLOW_EMPTY`, `JVC_AI_ENABLED` and `JVC_SEMANTIC_INDEXING` unset.
   Set the [health check](https://render.com/docs/health-checks) to `/api/health/live`.
   Deploy with this temporary start command (on Render, [Docker Command](https://render.com/docs/docker)).
   It answers the health check and returns HTTP 503 for everything else.
   ```sh
   node -e 'process.on("SIGTERM",()=>process.exit());require("http").createServer((q,r)=>{r.writeHead(q.url==="/api/health/live"?200:503);r.end()}).listen(+process.env.PORT,"0.0.0.0")'
   ```

4. Open a [shell on the running instance](https://render.com/docs/ssh) after it passes the check.
   In each shell run `cd /app; D=/var/lib/jbovlacku; B=apps/server/dist/backup.js; df -h "$D"`.
   If the old directory survived, choose another unused name in place of `new` here and in steps 6–8.
   For a fresh restore, check that both `new` and `new.restore-incomplete` are unused.
   Check [disk space](#move-the-dictionary) including room for growth and any old directory.
5. Upload each file to the disk under a temporary name, for example `scp -s archive USER@HOST:/var/lib/jbovlacku/archive.part` from your machine.
   Compare `sha256sum` on both machines before renaming the files to `archive`, `policy` and, if available, `vectors`.
   Repeat any interrupted upload.
6. Run `node "$B" --check "$D/archive"` and compare the digest with the saved one.
   Run `node "$B" restore "$D/archive" "$D/new" --policy "$D/policy"`.
   Check for `restore_complete` and review any policy differences.
   If you lose the shell, restart with the temporary command to end any remaining restore.
   Open a new shell as in step 4 and run `ls -la "$D"`.
   If `new` exists, the restore finished. Compare `$D/new/local-policy.json` with `$D/new/local-policy.archived.json` if present and use the backup line for the start checks.
   Otherwise remove only this attempt’s `new.restore-incomplete` if present and repeat step 6 from the files on disk.
7. If you saved vectors, run `mv "$D/vectors" "$D/new/semantic-vectors.sqlite"` before starting the server.
   After an interruption check the digest at the new name. Repeat the move only if the file is still at the old name.
8. Set `JVC_DATA_DIR=/var/lib/jbovlacku/new` and the [public settings](#public-server-configuration) with a fresh `JVC_SERVER_ID`.
   Apply [move step 4](#move-the-dictionary) before removing the temporary command.
   Redeploy with the image default and continue with the checks in move steps 5–7.

## Public server configuration

Set these environment variables when you run the server on the public internet behind a reverse proxy.
The server validates origin, host, and proxy values at startup and exits on invalid values.
When you want the default of an optional variable, leave it unset.
An empty value has the same effect as an unset variable only for `JVC_PUBLIC_ORIGIN`, `JVC_ALLOWED_HOSTS`, `JVC_CORS_ORIGINS`, `JVC_TRUSTED_PROXY_ADDRESSES`, and `JVC_PROXY_DIAGNOSTIC`.
An empty `JVC_CLIENT_IP_HEADER` stops the start.
An empty `JVC_SERVER_ID` also stops the start.
`JVC_SERVER_ID` is 1 to 128 characters.
Each character is an ASCII character from `!` through `~`.
The name has no space.
The server checks the name before it accepts records.

With `JVC_PUBLIC_ORIGIN` set, the server refuses to start unless the directory holds at least one accepted record.
Check `JVC_DATA_DIR` and the disk mount if the server reports no records.
Only for an intentionally empty dictionary, set `JVC_ALLOW_EMPTY=enabled` until the first record is accepted.
Remove this setting afterwards so a wrong path stops the next start.

| Variable                          | Value for a public server                                                                          | Reason                                                                                                       |
| --------------------------------- | -------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `HOST`                            | The listen address that the host requires (`0.0.0.0` on Render). The default is `127.0.0.1`        | The default serves the local machine only                                                                    |
| `PORT`                            | The port that the host assigns. The default is `8789`                                              | Matches the upstream port of the host proxy                                                                  |
| `JVC_PUBLIC_ORIGIN`               | The origin that readers open, such as `https://dict.example`, with no path and no final slash      | The server answers only for this host name and for loopback names. Browser writes must come from this origin |
| `JVC_ALLOWED_HOSTS`               | Empty                                                                                              | Use this list only when a private network or upstream proxy reaches the server under extra host names        |
| `JVC_CORS_ORIGINS`                | Empty, or comma-separated web origins that can read from and deliver signed records to this server | A listed origin has the same public access as a command-line client. It cannot use private AI assistance     |
| `JVC_TRUSTED_PROXY_ADDRESSES`     | Comma-separated IP addresses or CIDR ranges from which the host proxy connects                     | Without proxy trust, the server cannot tell one client network from another                                  |
| `JVC_CLIENT_IP_HEADER`            | The header that the proxy sets for the client IP address. The default is `x-real-ip`               | See the proxy setup steps below                                                                              |
| `JVC_PROXY_DIAGNOSTIC`            | Unset. Set `enabled` only during proxy setup                                                       | Its log lines record client IP addresses                                                                     |
| `JVC_DATA_DIR`                    | A directory on the persistent disk                                                                 | Holds accepted records, SQLite databases, and caches                                                         |
| `JVC_WRITE_LIMIT_MINUTE`          | Records per minute for each signing key and each client network. The default is `30`. Use `off` to disable this window | A shared network shares one allowance. Raising this also raises each key's allowance          |
| `JVC_WRITE_LIMIT_DAY`             | Records per day for the same two scopes. The default is `500`. Use `off` to disable this window    | Both windows accept a whole number from 1 through 100000, or `off`. An invalid value stops the start         |
| `JVC_STORAGE_QUOTA_BYTES`         | Unset. When set, a positive whole number of bytes                                                  | Limits the accepted inventory only. It is not a promise of free disk space                                   |
| `JVC_PROTOTYPE_BATCH`             | Unset on a public server                                                                           | `enabled` opens the batch and selection routes. They take no rate slot. Never enable them on a public server |
| `JVC_SERVER_ID`, `JVC_POLICY_URL` | The server name, and the URL of the operator policy                                                | The name is shown on receipts and on the About page                                                          |

## Proxy and TLS

Place a reverse proxy in front of the server so the proxy ends TLS and forwards HTTP requests to the Node process.
Configure the proxy to forward the reader `Host` header.

Hosting providers use different proxy address ranges and client IP headers.
Follow these steps once on a new host to find the right `JVC_TRUSTED_PROXY_ADDRESSES` and `JVC_CLIENT_IP_HEADER` values.
Turn off the diagnostic setting after you finish.

1. Set `JVC_PROXY_DIAGNOSTIC=enabled` and deploy the server.
2. From an outside machine, send one request with forged headers to an API route. Do not use a health path, because the diagnostic leaves health requests out:

```sh
curl -H 'X-Forwarded-For: 192.0.2.1' -H 'X-Real-IP: 192.0.2.1' https://dict.example/api/v1/capabilities
```

3. Read the `proxy_diagnostic` lines in the server log. The server logs at most five non-health lines per process start.
4. In each `proxy_diagnostic` line, `peer` is the IP address that connected directly to the server, which is the proxy. Put that `peer` address or its CIDR range into `JVC_TRUSTED_PROXY_ADDRESSES`.
5. Choose a header for `JVC_CLIENT_IP_HEADER` that holds your real IP address. Make sure that the forged `192.0.2.1` does not appear to the right of your address. Prefer a header that the proxy overwrites with one address. With a list header, add every proxy between the client and the server to `JVC_TRUSTED_PROXY_ADDRESSES`.
6. Deploy with both variables set. Make sure that `client_network` in the log matches your own network. Remove `JVC_PROXY_DIAGNOSTIC` and deploy again.

Write limits count one client network as one writer. A wrong or missing proxy trust puts every writer behind one shared limit.
With no trust list, the server sees the proxy address as the client network, so all writers share the 30 per minute and 500 per day allowance.
With a trust list but a missing or wrong client header, the network value is empty. All writers then share one empty bucket, and the server logs `client_address_missing` on the first such request and again at most once an hour while it happens.
An unrecognized proxy that forwards no client header can look like one ordinary client. That case produces no warning, so check `client_network` in the diagnostic lines during setup.

## Start and check the server

Build and run the server either from the [container package](development.md#container-package) or from the [standalone app](development.md#standalone-app) bundle (`npm run build` and `npm run start:built`).
To load an existing dictionary proposal before the first start, follow [initial Lensisku data](development.md#initial-lensisku-data).

The public API offers only the view selected by `JVC_VIEW` or by the loader.
The `served_views` list in `GET /api/v1/manifest` shows this offer.
A read that names another view gets HTTP 422 with `view_not_offered` and `field: "view"`. It starts no evaluation.
Readers can still fetch signed records, bodies and accepted history. They can use Mine in the browser with the server's view.

The server keeps at most two live evaluations. Each starts a ranking worker on first demand.
One calculation runs at a time across the server. Up to eight readers can wait, including readers of the same word.
After one second a reader can see the definitions without the ranking. A later visit can use the finished answer.
While one long ranking runs, readers of other words without a saved answer also see “Ranking was not calculated.” after one second.
After 60 seconds the server stops the ranking worker and starts a replacement on demand.
It remembers up to 64 timed out requests for one minute to avoid repeating the work.
Saving the dictionary and stopping the server do not wait for a ranking to finish.

Each live evaluation can keep credit for up to 16 trust graphs in 8 MiB.
The server drops the least recently used graph first. It skips graphs that exceed the cache size.
A checkpoint stores no credit. The first word after a restart can take longer.

The server opens its port before it loads the dictionary, and then writes the `listening` line to its log.
The `listening` line shows the accepted host names in `hosts`.
When the dictionary is loaded, the server writes `ready` with the duration in `startup_ms`. If the start fails, it writes `startup_failed` with the error message and exits with status 1.
Until the server is ready, readers get the browser application, and the API answers HTTP 503 with code `starting` and `Retry-After: 5`.
`GET /api/health/ready` returns HTTP 200 when the server is ready.

A ready server accepts requests. If it cannot use a saved evaluation, it computes one first. This can take a minute on a large dictionary.
Until that evaluation is there, word pages, search and other reads that need it still get HTTP 503 with code `starting`. Writes work during this time.
An open page that got this answer says that the server is starting, and reads itself again when the evaluation is there. The answer tells you nothing about whether a word has definitions.

After an evaluation worker stops, a read of the server view can start its repair. The read can use the completed state during repair.
After a write, the server evaluates the new state beside the requests. A record counts in the public view at the latest after the running evaluation and one more.
Writes that come without a pause do not stop this. They cost one evaluation after the other, and the server saves an evaluation at most once a minute.

Set `/api/health/live` as the health check path of the host. It answers HTTP 200 from the moment when the server listens.
Do not use `/api/health/ready` for that check. It answers HTTP 503 until the dictionary is loaded, which can take minutes on a large dictionary. A host that restarts an instance after a minute of failed checks then restarts a loading server forever.
The start and the first evaluation run in short steps, so a check can be late but does not wait for that work to end. On a dictionary of 90,000 records, live checks usually answered within 0.6 s. A read from a slow disk can hold one check for 1 to 3 seconds.
After `ready`, the work after a write runs in the same short steps.

While the server starts, a stop signal ends it at the end of the current short step. On a dictionary of 90,000 records, the server stopped within 0.4 seconds in each phase of a start.
When the server is ready, it allows ten seconds for ordinary work to finish.
A write or a checkpoint save can keep it open longer. Wait for exit before you start another writer.
After a kill, no accepted record is lost. Restart with the same directory. The operating system releases the lock.

On Render, a service with a disk has one instance, and each deploy stops it before the new one starts. So each deploy and each restart makes the dictionary unavailable at least for the duration of one start.
Render kills the process 30 seconds after `SIGTERM`, and this delay cannot be changed for a service with a disk. A kill after that delay is safe.

## The data directory

Mount a persistent local disk and point `JVC_DATA_DIR` to a directory on that disk, so that its content survives restarts and deploys.
Do not use a network share.
One process at a time uses the directory. The operating system releases the lock when that process ends for any reason, so a stopped or crashed server never blocks the next start. A copy of the directory is not locked.
The table below lists every file and subdirectory in `JVC_DATA_DIR` and what losing it causes.

| Path                         | Content                                                                                 | Result of loss                        |
| ---------------------------- | --------------------------------------------------------------------------------------- | ------------------------------------- |
| `coordinator.sqlite`         | Accepted records, their order, receipts, the submission list, and derived snapshot rows | Loss of the dictionary                |
| `objects/`                   | Signed envelopes, bodies, and import selections                                         | Loss of the dictionary                |
| `loaded-view.json`           | The selected view and the work budget that the loader recorded                          | Must be configured again by hand      |
| `local-policy.json`          | The local write policy: the write state, and the refused signing keys and texts         | The policy is lost at the next start  |
| `local-policy.archived.json` | The policy of an archive, after a restore with another policy. No program reads it      | Nothing                               |
| `assistance-spending.sqlite` | Spending records for AI assistance and embeddings                                       | The spending windows start again      |
| `semantic-vectors.sqlite`    | The meaning-search vector index                                                         | Paid provider work to build it again  |
| `package-parts/`             | Derived search package parts. The server deletes unreferenced old parts                 | Built again at the next start         |
| `evaluation-cache/`          | Derived evaluated checkpoint state                                                      | Calculated again after the next start |
| `.node-data-lock.sqlite`     | The lock on this directory. Never delete, copy over, or replace it while a process runs | Nothing                               |
| `.node-data-lock.owner`      | The role and process ID of the last process that took the lock, for the error message   | Nothing                               |
| `indexes.sqlite`             | Unused legacy search database. Delete it when the server is stopped                     | Nothing                               |

`coordinator.sqlite` also holds the table `submissions`.
That table starts empty in this release.
The server does not fill it from older receipts.
Each row stores the server clock at first acceptance. It does not store an author date.
The removal of a [withheld text](#withhold-a-text) does not delete the row. The recent list hides it, and its number stays.
A restore keeps each saved number and server id.
The next submission sorts above the highest restored number.
A new server id applies only to rows accepted after the restore.

An index in `semantic-vectors.sqlite` without layout version 1 stays unchanged.
The server starts. Meaning search stays off. Word pages, exact search, and publication continue.

`coordinator.sqlite` holds one number for the format of the stored snapshots. A server refuses a directory with another number.
A new core version stores derived rows in a new form. The first start of that version deletes the old rows in pages of 500.
The server answers live health requests during this work. A stop signal ends it, and the next start continues it.
Do not run an older server version on the same directory after an upgrade. An older writer can leave snapshot rows that the newer server trusts.

### Save the dictionary and restore it

Three commands of the built server program save a data directory to one file, check such a file, and build a new directory from it:

```sh
JVC_DATA_DIR="$source" node apps/server/dist/backup.js "$archive"
node apps/server/dist/backup.js --check "$archive"
node apps/server/dist/backup.js restore "$archive" "$new_directory" [--policy "$current_policy"]
JVC_DATA_DIR="$new_directory" node apps/server/dist/main.js
```

Square brackets mark an optional part. Type the command without the brackets.
The first command works beside a running server. It saves every record that the server accepted before the command read the database, and no later one.
Set a backup interval for each deployment based on how much work you can accept losing.
If the disk fails, the server loses records accepted since the last backup, even if their authors have receipts.
Keep backups on a different machine from the data directory.
Run it with the same `JVC_VIEW` and `JVC_STATE_TRAVERSAL_LIMIT` as the server. Do not change the policy or the view while it runs.
The archive is private, and it is not encrypted. It holds the reasons for refused keys and texts, and the spending records. It holds no provider keys and no author keys.
Each command prints one line. Keep the line of the backup in another place than the archive, because its `digest` is the SHA-256 of the file. The line of a check has the same `digest` if the file is the same.
A check needs no server and no data directory. It verifies every signature, but it cannot tell you whether a newer backup exists.
A command that fails exits with status 1 and names the problem. A failed backup leaves no archive. If a stop leaves `ARCHIVE.partial`, delete it and run the backup again.

Check the archive before each restore. Then restore to a path that does not exist yet, on a disk with room for the archive and a complete second dictionary.
Before the first public use and after each upgrade, practice a restore into a new directory and compare `snapshot` and `view` with the printed restore line as in step 5 below.
The restore works in `NEW_DIRECTORY.restore-incomplete` and gives the directory its final name as the last step. No server starts on a directory with the first name.
After a failure or a stop, the command does not continue or delete that directory. Delete it yourself and run the restore again.
Without `--policy`, the archived policy applies, also its `writes` state. With `--policy`, the file that you name replaces the archived policy completely, and the archived policy stays in `local-policy.archived.json`. The printed line counts the refused keys and texts that only the archive has.
If the file that you name refuses texts of the archive, the restore leaves them out. `withheld` in the printed line counts their records. If it is not 0, the `snapshot` of the new server differs from the one in that line.
The [empty policy](#stop-writes-or-refuse-one-key) is a valid JSON file without restrictions. It opens the writes and refuses no key, whatever the archive says. The command refuses a file of zero bytes.

A restore does not bring back these things. Set them again on the new host:

- the server name and the other host settings
- write limits and the storage quota
- budgets for AI help
- provider keys
- the meaning search index

Give the new server another `JVC_SERVER_ID`, because old page positions of readers belong to the old name.
Keep AI help off until you compare the restored spending records with the provider's bill. Charges after the backup are not in the archive.
The first start builds the search packages and the evaluation again. [Save and restore the meaning search index separately](#first-load-and-recovery-on-a-host-with-one-disk) to avoid paying for it again. If you must rebuild it, set [spending limits](#meaning-index-limits) first.
The archive omits import files, and a new journal can publish a second copy of a definition.
Keep the source archive, `journal.sqlite`, and the importer's key separately from the backup, along with each external dump at its recorded path for a SQL import (see the [importer README](../packages/importer/README.md)).

### Move the dictionary

Keep the old directory until the new server works. Never reopen writes on the old server.
If the policy file vanished, put it back before any restart. Otherwise the server loses its restrictions.
If the source never had a policy, use the [empty policy](#stop-writes-or-refuse-one-key) with `writes` set to `stopped`.

1. Stop any separate index jobs. Restart the old server without `JVC_AI_ENABLED` or `JVC_SEMANTIC_INDEXING`.
2. Change only `writes` to `stopped` in the old [policy](#stop-writes-or-refuse-one-key). Wait for `policy_loaded` with stopped writes and both refusal counts. Let any writes already in progress finish.
3. Make and check the [backup](#save-the-dictionary-and-restore-it). For a destination with [one disk](#first-load-and-recovery-on-a-host-with-one-disk), follow that procedure with this backup. Otherwise, restore the archive on the new host with its stopped policy. For vectors, follow steps 2 and 7 of that procedure to save and install a compact copy.
4. Keep AI and indexing off. Restore the source values of `JVC_VIEW` and `JVC_STATE_TRAVERSAL_LIMIT`, including any explicit view override. For [meaning search](semantic-search.md), restore `JVC_SEMANTIC_PROFILE` and any `JVC_SEMANTIC_ROUTE`. Leave unused settings unset. An empty route prevents startup.
5. Start the new server. Check the stopped policy and both counts in the log. Compare `snapshot` and `view` from `GET /api/v1/manifest` with the restore line. For a null view expect `jve1:` with 64 zeros. Investigate differences, including any newly withheld texts, before directing readers here.
6. Use the [policy command](#stop-writes-or-refuse-one-key) to change only `writes` to `open` on the new server. Keep both `refused_keys` and `refused_bodies`. Check `policy_loaded` again.
7. Compare spending records with the provider’s bill. To resume AI, set [`JVC_AI_KEY_FILE`](development.md#optional-ai-assistance) and restart with `JVC_AI_ENABLED=enabled`. Check meaning search before enabling indexing.

These are the costs for a dictionary with 89,688 records on a virtual machine with fast local disks. Another host gives other times.

| Command | Time | Peak memory | Disk |
|---|---|---|---|
| Backup, server stopped | 90 s | 0.7 GB | 83 MB for the archive |
| Backup beside a server with one write every two seconds | 89 s | 0.7 GB | 83 MB, and the write-ahead log of the database grew from 3 MB to 4 MB |
| Check | 65 s | 0.35 GB | none |
| Restore | about 6 min | 1.3 GB | 2.9 GB for the new directory |

In a one-disk trial with two processors and 8 GiB of memory, the first start took 31 seconds. The directory and archive used 3.1 GB together without the vectors.
In a separate trial, the command in [step 2](#first-load-and-recovery-on-a-host-with-one-disk) saved all 79,993 texts in 9 seconds. The source used 2,091 MB and the compact copy used 1,711 MB.
The meaning search index of this dictionary has about 80,000 texts. From the recorded usage of earlier runs, a full rebuild needs about 8.6 million tokens, which cost between 0.09 and 0.34 USD at the [default prices](semantic-search.md).
A server and a restore on one host need the memory of both at the same time.

### Stop writes or refuse one key

`local-policy.json` in the data directory controls writes without a restart. Write a complete new file beside it and rename it over the old name. A rename is atomic, so the server never reads a half-written file.
Without an editor, upload a replacement under a temporary name and check its digest before renaming it.
To change only the write state, run this in the data directory with `stopped` or `open` as the last argument:

```sh
node -e 'const fs=require("fs"), p="local-policy.json", policy=JSON.parse(fs.readFileSync(p));
policy.writes=process.argv[1]; fs.writeFileSync(p+".new",JSON.stringify(policy)); fs.renameSync(p+".new",p)' stopped
```

This empty policy clears every restriction:

```json
{"version":1,"writes":"open","refused_keys":[],"refused_bodies":[]}
```

Set `"writes":"stopped"` to refuse all new dictionary writes. Reads, search and AI help keep working. Internal publication and checkpoints continue.
To refuse one signing key, add an entry to `refused_keys`. Each entry has exactly `key`, `reason` and `since`. The key is `ed25519:` followed by 64 lowercase hexadecimal digits. The reason is private text of up to 500 characters, and the server never prints or serves it. The `since` value is a UTC timestamp such as `2026-12-27T10:00:00Z`. It records the decision and never schedules it.
`refused_bodies` lists the hashes that the server refuses as record bodies. Leave it out or use `[]` for an empty list. A value of `null` makes the policy file invalid.

The server compares the file contents every two seconds, so a valid replacement applies within ten seconds even when the size and the file time do not change. It reads the file again at the end of a long start.
On application it logs `policy_loaded` with the write state and the counts. On a bad file it logs `policy_rejected` with the file name and the failing field, and it repeats that line only when the error changes.
A bad file never stops the server and never opens it. While the server runs it keeps the last good policy, even if the file vanishes. Only the valid empty policy clears the restrictions.

If the file is absent at the first start, writes are open and the server logs `policy_absent`. Deleting the file therefore loses the policy at the next start. Keep the file.
If the first file is invalid, the process stays alive and unready. Live health checks answer 200 and other API calls answer 503 `starting`. Correct the file and the start continues without a restart.

A writer that reaches a limit keeps its signed record. The browser sends it again later by itself. A refusal answers 429 `write_limit` with `Retry-After` in seconds, or 503 `writes_stopped` with 300, or 403 `admission_refused` for a refused key.

### Withhold a text

A rule in `refused_bodies` withholds one text by its hash. The signed records of the text stay with their positions and signatures.
Within ten seconds, the server stops accepting the text as a new record body. At the next restart, it removes the stored body and its derived copies.
Until that restart, readers can still get a text that the server already has. If this is urgent, restart immediately.

1. Find the hash of the text. On the page of the definition, the address ends with the ID of its record. It starts with `jve1:` or `jve1%3A`, and both forms work here. Ask the server for that record:

   ```sh
   curl -s "https://$server/api/v1/events/$record_id" |
     node -p 'JSON.parse(require("fs").readFileSync(0)).header.content.hash'
   ```

2. Search for the sentence on your server. Another record can have the same sentence with other notes, sources, or another language. Such a record has another hash, so find its hash in the same way and give it its own rule. Two records with the same hash need one rule.
3. Add an entry for each hash to `refused_bodies`, and replace the file as the section above describes:

   ```json
   {"hash":"sha256:<64 lowercase hex digits>","reason":"private note","since":"2026-12-28T10:00:00Z"}
   ```

4. Wait for `policy_loaded` in the log. Its `refused_bodies` is the number of your rules.
5. Leave free space equal to twice the size of the largest database file in the data directory. Restart the server with the same data directory. If records lost stored bodies, `bodies_withheld` gives their count.
6. Search for the sentence again.
7. Make a new [backup](#save-the-dictionary-and-restore-it), and delete the older ones or keep them private. Older archives and saved copies of `semantic-vectors.sqlite` can still hold the text. Delete those vector copies or keep them private.

Each entry has exactly `hash`, `reason` and `since`. The rule names the text and not the record. If an entry has the field `event`, the server refuses the file and names that field.
Keep the rule after the restart. It refuses the text when an author, another reader or an import sends it again. The answer to such a write has `"body_status":"withheld"`. `GET /api/v1/bodies/HASH` answers 403 `withheld`.
A changed sentence is a new text with a new hash, and it needs a new rule. A later import of the same source keeps the hash only with its [journal](development.md#initial-lensisku-data), so keep that file.
The offline loader reads the same policy file. It leaves the refused texts out and prints their number as `withheld`.

A record can name a signed envelope or an import selection as its body. These files stay available in their original roles and in new backups.
`withheld_object_retained` gives the hash of each such file. The body route still refuses it after restart.
A backup fails if a record still refers to a refused hash as a stored body. Restart the server first.

If a rule refuses the text of the view that the server uses, the start fails before it removes anything, and the message names the view. Take the rule out, or load or select another view first.
If a start stops during the removal, the next start does it again.
To allow a text again, delete its rule. This does not bring the text back. The next writer who sends it fills all of its records at their old places.

On a dictionary with 89,688 records, one removal made the dictionary unavailable for about 65 seconds from the stop signal to the first answers of search and word pages. An ordinary restart took about 30 seconds in the same test. Live health checks kept their answers, and the slowest one took less than one second.
The databases had 4.3 GB and 2.1 GB before it, and 1.3 GB and 1.7 GB after it. The removal needed 2.3 GB of extra disk space while it ran.
The removal deletes all search packages and saved evaluations, and the server builds them again. The meaning search index keeps vectors that other indexed records use.
Removal makes no provider calls. A record still waiting for indexing can need a new request for an input that the removal deleted. An interrupted provider call with no saved result follows the usual retry rules.

The server also checks a restored meaning index for refused texts that the dictionary no longer holds. Start the server with the policy before running a separate index job.
The removal rewrites the affected databases, because free space in a database file can hold older copies. The files are often smaller after that. It deletes the unused `indexes.sqlite`.
If the disk is full, the start fails, and its message names the database that can still hold old copies. Make space and start the server again.
A stop signal during the removal can take some seconds.

The removal does not reach these copies:

- old archives, saved copies of `semantic-vectors.sqlite` and disk snapshots
- browsers, proxies, saved search packages, other servers, and AI providers that already got the text

### Give the dictionary more room

`JVC_STORAGE_QUOTA_BYTES` counts the canonical bytes of the distinct objects that the accepted inventory references: envelopes, retained bodies and import selections. It does not count history, unreferenced files, projections or search packages. It is not a promise of free disk space.
A write that would grow past the quota answers 503 `storage_quota` with `Retry-After: 3600`. A change with no net growth still passes, even when you lower the quota below the current usage.
To relieve it, raise the setting and restart, or remove the setting. Nothing else limits the size of the dictionary.

### Raise the shared write settings

Each signing key and each client network has its own allowance. A shared network shares both limits.
Count envelopes, not exercises. A definition and a judgment about it are two envelopes. Sixteen students who each publish one definition and one judgment need 32 slots. Thirty students doing nine such exercises need 540.
The default day limit of 500 fits a class of 30 students with nine exercises only if you raise it. Raise both settings together when a whole class works behind one network address.
A minute limit delays the remaining records rather than losing them. Raising the minute limit also raises each key's allowance, because one setting applies to both scopes.

## Meaning index limits

`JVC_SEMANTIC_STORE_ASSOCIATIONS`, `JVC_SEMANTIC_STORE_VECTORS`, and `JVC_SEMANTIC_STORE_BYTES` are optional.
Leave a variable unset to turn that limit off.
A set value is a positive safe integer.
The server and the operator indexing command use the same values.
Limits on one request and the spending limits in the next section stay.

After an update, the server builds a new generation.
Meaning search is incomplete until that generation is complete.
The previous generation stays available for rollback.

The server removes only a generation that it built.
A generation from the operator command stays until you retire it.
Stop the server.
From the repository root, list every generation.

```sh
npx tsx apps/server/src/semantic-cli.ts --data "$JVC_DATA_DIR" --command status
```

The command prints one JSON object.
`entries` is the number of associations in that generation.
`current` is true for the published generation.
`previous` is true for the generation before it.
`built_by` is `server` for a generation that the server built.
`built_by` is `operator` for a generation that the operator command built.

```json
{"event":"generations","generations":[{"id":"current-id","state":"completed","entries":2,"current":true,"previous":false,"built_by":"server"},{"id":"previous-id","state":"completed","entries":1,"current":false,"previous":true,"built_by":"server"},{"id":"operator-id","state":"paused","entries":1,"current":false,"previous":false,"built_by":"operator"}]}
```

Retire a generation that nobody uses.
That generation has `current` false and `previous` false.
Choose an operator job where `built_by` is `operator`.
Make sure that both flags are false.
A paused server job can still be waiting to resume.
Set `JVC_INDEX_JOB` to its id.

```sh
npx tsx apps/server/src/semantic-cli.ts --data "$JVC_DATA_DIR" --command retire --job "$JVC_INDEX_JOB"
```

The retire command refuses a generation that is still current or the previous generation.
With `--job`, status answers for that one generation.
The indexing guide states the store limits.

## What AI help can cost

When `JVC_AI_ENABLED=enabled` is set, the server enforces five spending limits and one concurrency limit across all its paid provider calls.
Paid calls of the server include editor AI assistance, query embeddings for meaning search, and background index embeddings.

| Scope | Window | Default | Configuration variable |
| --- | --- | --- | --- |
| Whole server | Any 30 days | 100 USD | `JVC_AI_MONTHLY_BUDGET_USD` |
| Whole server | Any 24 hours | 10 USD | `JVC_AI_DAILY_BUDGET_USD` |
| Whole server | Any hour | 7 USD | `JVC_AI_HOURLY_BUDGET_USD` |
| One client network | Any 24 hours | 2 USD | `JVC_AI_NETWORK_DAILY_BUDGET_USD` |
| One client network | Any hour | 1 USD | `JVC_AI_NETWORK_HOURLY_BUDGET_USD` |
| One client network | Running at the same time | 2 requests | Constant in the service |

An index run that you start with `semantic-cli.ts` while the server is stopped counts in the same ledger and stops at the 30-day limit.
The limits for an hour and for 24 hours do not apply to that run. Set its own ceiling with `--max-cost-usd`.

Without a trusted proxy setting, the server uses the address of the connection.
If a proxy makes those connections, all visitors through it share one network allowance.

Network limits count what a network already spent, including the settled answers of its running requests, while the server limits also count the full reservation of each running request.
When a network already runs an AI task, its second task must leave room in the hour for ordinary help with places from another network.
The service reserves about 0.24 USD for that help at the default prices.
The server refuses the second task if it would leave too little room. Try again when the first task ends, or sooner if other work has finished. The page suggests a retry time. Other limits can still apply.
A low hourly limit can restrict each network to one AI task at a time, even if help with places is disabled.
One very large request can still make others wait when much of the hour is already used.
When a limit is reached, only AI assistance and meaning search stop.
Word search, dictionary reading, and record writes continue without change, and the editor works by hand.

The server runs up to four AI tasks at the same time (`JVC_AI_CONCURRENCY`), and as many embedding requests beside them.
Keep the default of four on a public server. With one or two places, one author with two running tasks makes all others wait.

Set a separate spending limit for the API key in the provider console, under its API key or billing limit page.
The server calculates costs from its configured prices, and the provider limit still stops spending if those prices do not match.

The default model is `openai/gpt-6-luna` on `openai` with `xhigh` reasoning.
The input price is 0.125 USD per million tokens. The output price is 0.5 USD per million tokens.
To change models, set `JVC_AI_MODEL`, `JVC_AI_PROVIDER_ROUTE`, and `JVC_AI_REASONING_EFFORT`.
Set `JVC_AI_INPUT_PRICE` and `JVC_AI_OUTPUT_PRICE` for the route. Use the highest input rate, including cache writes.
For example, use `openai/gpt-6.1-terra`, `openai`, `medium`, 1.25, and 5.

The reservation covers three turns per task. Each turn counts the request bytes, 1,024 formatting tokens, and the output limit.
It also counts one correction per turn on average and includes any new frame in later turns. See the [reservation formula](development.md#optional-ai-assistance).
The largest startup probe reserves about 1.39 USD at the default model and prices.
With the example settings, ordinary help with places reserves about 1.74 USD. Two such requests can run together under the default limits.
Large requests can exceed the 7 USD hourly limit.
All models use the same output limits for each task and effort. Set `JVC_AI_MAX_TOKENS` to override them.
Long raw responses from the two tested models used about 17 to 20 bytes per output token, mostly for encrypted reasoning.
The server reads up to 512 KiB per call and removes encrypted reasoning before it keeps a response or sends a follow-up.
When the byte-limit probe exceeds the smallest server limit, startup logs `ai_limit_small`.

Each call tells the provider to refuse a price above the configured one.
If the configured prices are too low, the provider refuses every AI request, so check them first when all requests fail.
An empty model price, provider name, route, or model name stops startup while AI assistance is enabled.

A running job holds its reservation. Before each call, the server makes sure that the remaining reservation covers that call.
When the job ends, only the calls that the server sent still count.
An answer counts its reported cost, or its own worst case if the cost stays unknown.
The server adds the upstream charge only when the answer says that it used your own upstream key and gives that charge.
If the answer omits that charge, the ledger can count only the fee from the provider that routes the call.
Set a separate limit on the upstream key.
A provider error with a valid reported cost counts that cost, including zero.
An ordered stop cancels active requests and saves the charges for sent answers.
After a crash, a request that was still open counts its full worst case.
The server logs one `ai_budget` event with `"state":"reached"` when a server limit is reached and `"state":"resumed"` when calls resume.

The server saves all charges in `assistance-spending.sqlite` inside `JVC_DATA_DIR`.
The ledger keeps entries from the last 24 hours and one daily sum for each closed UTC day in the 30-day window.
The 30-day count survives a restart or crash.
Before you copy `assistance-spending.sqlite` by hand, stop the server. While it runs, the last charges can be only in the separate file `assistance-spending.sqlite-wal`, and a copy without them counts too little.
Keep the copy private. After you restore an older copy, compare it with the provider's bill before you enable AI assistance again.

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

## Problems

If a server, loader, or operator command ends with `The data directory is in use by ROLE (process PID)`, stop the process that the message names first.
A `.node-data-lock` directory comes from an older server version. The server ignores it, and you can delete it.

If a start ends with `This data directory uses the legacy coordinator blob, which is no longer supported.`, the directory comes from the first prototype.
The server refuses that directory and does not convert it. Start with a directory that a later server wrote, or with a new empty directory.

If a start ends with `This data directory uses another snapshot format, which this server does not support.`, a different server version wrote the directory.
The server changes nothing in it. Use the server version that wrote it.

If every request returns HTTP 421, the proxy does not forward the reader `Host` header, and its own upstream name for the server is not a loopback name.
Configure the proxy to forward the `Host` header, or add that upstream name to `JVC_ALLOWED_HOSTS`.

If the log shows `{"event":"client_address_missing"}` after the proxy setup, the proxy configuration no longer matches what the host proxy sends.
Every writer then shares one empty network bucket. Follow the proxy setup steps again.

If the log shows `{"event":"evaluation_memory_grew"}`, an evaluation worker grew past its reservation. This growth can slow updates, and the size in the log does not predict total memory use.

If writers get HTTP 429 `write_limit` while the dictionary is small, one network or one key reached its window. The answer carries `Retry-After` in seconds and the browser retries by itself. Raise both shared settings for a class behind one address.
If writers get HTTP 503 `writes_stopped`, the local policy stops writes. If they get 403 `admission_refused`, the policy refuses that key. Read `policy_loaded` in the log for the current state and counts.
If writers get HTTP 503 `storage_quota`, raise or remove `JVC_STORAGE_QUOTA_BYTES` and restart. If they get 503 `busy`, the server is holding its waiting places or its rate history is full. Both answer with a short `Retry-After`.

If a slow upload ends with HTTP 408 or a closed connection, the client took more than 15 seconds to send the headers or more than 60 seconds to send the whole request. The server ends that timer when it has the complete request, so a slow answer never cancels a write already in progress.
