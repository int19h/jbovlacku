# Operator guide

Use this guide to run a public Node server for the dictionary.
For local builds, tests, and development flags, use the [development guide](development.md).
No setting in this guide requires a specific hosting provider.

## Build and start the server

Build and run the server either from the [container package](development.md#container-package) or from the [standalone app](development.md#standalone-app) bundle (`npm run build` and `npm run start:built`).
To load an existing dictionary proposal before the first start, follow [initial Lensisku data](development.md#initial-lensisku-data).
Place a reverse proxy in front of the server so the proxy ends TLS and forwards HTTP requests to the Node process.
Mount a persistent disk and point `JVC_DATA_DIR` to a directory on that disk so accepted records, SQLite databases, and caches survive restarts and deploys.

## Public server configuration

Set these environment variables when you run the server on the public internet behind a reverse proxy.
The server validates origin, host, and proxy values at startup and exits on invalid values.
Leave an optional variable unset or empty when you want its default behavior.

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

If every request returns HTTP 421, the proxy does not forward the reader `Host` header, and its own upstream name for the server is not a loopback name.
Configure the proxy to forward the `Host` header, or add that upstream name to `JVC_ALLOWED_HOSTS`.

## Find the proxy configuration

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

If the log later shows `{"event":"client_address_missing"}`, the proxy configuration no longer matches what the host proxy sends.
