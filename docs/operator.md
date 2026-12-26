# Operator guide

Use this guide to run a public Node server for the dictionary.
For local builds, tests, and development flags, use the [development guide](development.md).
No setting in this guide requires a specific hosting provider.

## Public server configuration

Set these environment variables when you run the server on the public internet behind a reverse proxy.
The server validates origin, host, and proxy values at startup and exits on invalid values.
When you want the default of an optional variable, leave it unset.
An empty value has the same effect as an unset variable only for `JVC_PUBLIC_ORIGIN`, `JVC_ALLOWED_HOSTS`, `JVC_CORS_ORIGINS`, `JVC_TRUSTED_PROXY_ADDRESSES`, and `JVC_PROXY_DIAGNOSTIC`.
An empty `JVC_CLIENT_IP_HEADER` stops the start.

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
| `JVC_SERVER_ID`, `JVC_POLICY_URL` | The server name used in cursors, and the URL of the operator policy                                | Shown to readers on the About page                                                                           |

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

## Start and check the server

Build and run the server either from the [container package](development.md#container-package) or from the [standalone app](development.md#standalone-app) bundle (`npm run build` and `npm run start:built`).
To load an existing dictionary proposal before the first start, follow [initial Lensisku data](development.md#initial-lensisku-data).
The `listening` line in the server log shows the accepted host names in `hosts`.
`GET /api/health/ready` returns HTTP 200 when the server is ready.

## The data directory

Mount a persistent local disk and point `JVC_DATA_DIR` to a directory on that disk, so that its content survives restarts and deploys.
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

## Problems

If every request returns HTTP 421, the proxy does not forward the reader `Host` header, and its own upstream name for the server is not a loopback name.
Configure the proxy to forward the `Host` header, or add that upstream name to `JVC_ALLOWED_HOSTS`.

If the log shows `{"event":"client_address_missing"}` after the proxy setup, the proxy configuration no longer matches what the host proxy sends.
