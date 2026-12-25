# Operator guide

Use this guide to run a public Node server for the dictionary.
For local builds, tests, and development flags, use the [development guide](development.md).
No setting in this guide requires a specific hosting provider.

## Health checks, restarts, and deploys

Configure the hosting provider and deployment workflow for early startup listening and clean process restarts.
The server opens its HTTP port before it loads the dictionary so provider health probes receive an immediate answer.
The operating system releases the data directory lock automatically when a process exits.

- Set `/api/health/live` as the HTTP health probe path of the host. It answers HTTP 200 as soon as the process starts listening. `/api/health/ready` answers HTTP 503 until the dictionary finishes loading, which takes minutes on a large dictionary. Some hosts restart an instance after one minute of failed probes. Pointing the probe at `/api/health/ready` makes such a host restart a loading server forever.
- During startup, single health probes can time out while a long startup step runs. Those pauses stay below the one-minute limit after which a host restarts an instance.
- During startup, readers receive the static browser application and an HTTP 503 `starting` answer with `Retry-After: 5` from the API. The server log records `listening`, and then `ready` with `startup_ms` or `startup_failed` with the error message.
- Keep the data directory on a local persistent disk and not on a network share. A stopped or crashed server never blocks the next start. A second server, loader, or operator command on the same data directory fails immediately and names the role and process ID of the active holder.
- A ready server stops within 10 seconds after `SIGTERM`. A server that is still starting stops when the running step ends. On a large dictionary, one startup step can take 20 to 30 seconds. If the host kills the process earlier, no accepted record is lost, and the next start needs no manual step.
- On Render, a web service with a persistent disk runs one instance, and each deploy stops the old instance before the new instance starts. Each deploy or restart makes the dictionary unavailable for the duration of one startup. Render gives a fixed 30-second `SIGTERM` shutdown delay on disk services, and a kill after 30 seconds is safe.
