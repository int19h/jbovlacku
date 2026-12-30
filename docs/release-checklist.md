# Release checklist

## Before an operator opens a server

- [ ] Choose and publish the first public view. Name its trust roots and the witnesses that can attest control of imported accounts.
- [ ] Choose the imports and keep the source evidence for each set. Follow the [import guide](operator.md#import-lensisku-text) and the [rules for source rights](format.md#remaining-body-fields).
- [ ] Load the chosen proposal and view with the server stopped. Follow the [initial data steps](development.md#initial-lensisku-data).

The first load on a managed host where the disk belongs to the running service is still untested.

- [ ] Publish the server's admission and retention policy. Describe what it accepts, keeps, and withholds. Set the [policy link](operator.md#source-code-and-policy-links).
- [ ] Set the [public write and storage limits](operator.md#public-server-configuration). Leave `JVC_PROTOTYPE_BATCH` unset. Try the [write stop](operator.md#stop-writes-or-refuse-one-key) and the [text withholding procedure](operator.md#withhold-a-text).
- [ ] Decide whether to offer AI help. If you offer it, name the provider in your policy and set the [spending limits](operator.md#what-ai-help-can-cost).
- [ ] Set the public domain and HTTPS origin. Test the [proxy setup](operator.md#proxy-and-tls) and the [startup and health checks](operator.md#start-and-check-the-server).
- [ ] Set a [backup interval and keep private copies on another machine](operator.md#save-the-dictionary-and-restore-it). Try a restore in a separate directory. Start the restored server and make sure that it serves the expected view.

## Before a project release

- [ ] Name the features and limits of this release in the [implemented scope](implemented-scope.md).
- [ ] Run the [tests for the release revision](development.md#tests-and-evidence). Record the results and the exact revision.
- [ ] Complete the [reviews and human tests](development.md#review-and-human-tests). Try reading, publishing with disposable keys, and reading the accepted change.
- [ ] Make sure that the release includes the [third-party notices](dependencies.md). On the candidate server, open the [source and policy links](operator.md#source-code-and-policy-links) from About.
- [ ] Get separate authorization for public deployment and live dictionary contributions. Follow the [release boundary](development.md#release-boundary).
