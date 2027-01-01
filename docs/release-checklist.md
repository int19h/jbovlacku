# Release checklist

## Before an operator opens a server

- [ ] Choose the trust roots and their allocations for the first view.
- [ ] Choose the imports and keep their source evidence. Follow the [import guide](operator.md#import-lensisku-text) and the [rules for source rights](format.md#remaining-body-fields). The importer creates the selection and signs a view that names it. Its view has no account witnesses and turns account authority off.
- [ ] Load the signed proposal and view with the server stopped. Follow the [initial data steps](development.md#initial-lensisku-data).
- [ ] Decide whether to offer AI help. Publish the server's admission, retention, and curator key recovery policy. Describe what it accepts, keeps, and withholds. If you offer AI help, name the provider. Set the [policy link](operator.md#source-code-and-policy-links).
- [ ] Set the [public write and storage limits](operator.md#public-server-configuration). Leave `JVC_PROTOTYPE_BATCH` unset. If you offer AI help, set its [spending limits](operator.md#what-ai-help-can-cost).
- [ ] Set the public domain and HTTPS origin. Before opening, try the first load on the chosen host. For a host with one disk, follow the [host procedure](operator.md#first-load-and-recovery-on-a-host-with-one-disk). Start the server and test the [proxy setup](operator.md#proxy-and-tls) and the [startup and health checks](operator.md#start-and-check-the-server).
- [ ] Set a [backup interval and keep private copies on another machine](operator.md#save-the-dictionary-and-restore-it). Try a restore in a separate directory. Start the restored server and make sure that it serves the expected view.
- [ ] Publish a definition made for this test. Try the [write stop](operator.md#stop-writes-or-refuse-one-key), then restore writes. Try the [text withholding procedure](operator.md#withhold-a-text) with the test definition.

## Before a project release

- [ ] Name the features and limits of this release in the [implemented scope](implemented-scope.md).
- [ ] Run the [tests for the release revision](development.md#tests-and-evidence). Record the results and the exact revision.
- [ ] Complete the [reviews and human tests](development.md#review-and-human-tests). Try reading, publishing with disposable keys, and reading the accepted change.
- [ ] Make sure that the release includes the [third-party notices](dependencies.md). On the candidate server, open the [source and policy links](operator.md#source-code-and-policy-links) from About.
- [ ] Get separate authorization for public deployment and live dictionary contributions. Follow the [release boundary](development.md#release-boundary).
