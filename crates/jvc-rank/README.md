# Exact ranking, approximate decisions, and numerical tasks

This crate implements section 8 of the [format specification](../../docs/format.md) with exact fractions.
Its calculation profiles are `simple-routes-bounds-v1` and `simple-routes-shun-v1`.
`BigRational` stores a fraction with integers that can grow beyond machine integer sizes.
The library builds for native Rust and `wasm32-unknown-unknown`.

The `approximate` module prepares rows for `simple-routes-shun-f64-v1` under `jvc-f64-rows-v1`.
It compares and divides rational weights before float conversion, uses compensated sums, and rejects unavailable numerical inputs.
It also supplies complete route stages and the 65 relaxed estimates with their scalar tail.
Synchronous calls and owned tasks use the same numerical guards and compensated sums.
The `approximate::decisions` module supplies non-certified decisions and layers. It does not implement jobs.
`jvc-state::prepare_approximate_context` shares semantic resolution with the exact path and uses this row helper.
The [format specification](../../docs/format.md#approximate-shun-calculation) defines its non-certified contract.

The caller supplies a resolved graph.
An actor represents one identity continuity group.
The state layer resolves continuity, scoped trust, conflicting opinions, and private weights before it supplies this graph.
It merges duplicate destinations before normalization.
It normalizes each original positive row before it removes blocked destinations.
It also zeroes blocked actors' own allowances and outgoing rows.
Missing identity or eligibility data must produce an unavailable state in the caller.

`Graph::new` rejects self edges, duplicate destinations, nonpositive shares, and rows whose shares exceed one.
It selects `Profile::BoundsV1` and supplies an empty refusal relation without allocating target lists.
`Graph::with_refusals` accepts an explicit profile and resolved refusal lists.
Each target lists the actors whose effective shuns forbid entry.
The constructor sorts these lists and rejects duplicates or invalid actors.
Under `Profile::ShunV1`, a route cannot enter a target that any earlier actor on that route shuns.
The rejected route supplies neither judgment weight nor onward mass. Its share disappears without redistribution.
The target's own allowance, prior credit, and independent permitted routes remain eligible.
`Profile::BoundsV1` discards supplied route refusals and preserves the old expansion rule.
It keeps the existing direct-edge resolution in the state layer.
`normalize_row` accepts distinct resolved destinations and positive weights.
It divides weights by the larger of their sum and one.
It then removes blocked destinations without enlarging surviving shares.
The helper does not merge contradictory weights or resolve scope.

`rank` returns an interval for every actor and reports completed expansion work.
`Ranker::advance` retains complete stages for a later total budget.
It costs every positive edge attempt before each stage, including attempts that revisit an actor or encounter a refusal.
It merges prefixes by visited actor set and endpoint.
A failed stage leaves the retained lower totals and completed work unchanged.
If `Ranker::advance` returns a resource error, `bounds()` retains valid intervals for the last complete stage.
Those intervals do not represent the reference result for the requested budget.
The caller must not label them with that budget or report them as a successful result for that request.

An unfinished calculation keeps all completed contributions in its lower result.
Its upper result adds exactly 65 relaxed terms, from `f` through `alpha^64 * P^T^64 * f`.
It then adds `alpha^65 * sum(f) / (1-alpha)` to each actor's upper endpoint.
The first relaxed frontier gives no lower credit.
The upper calculation ignores route refusals as well as repeated actors.
An unfinished `simple-routes-shun-v1` upper endpoint can include forbidden routes. It does not measure received influence.
The selected algorithm name and the result's `exact` flag identify this limitation.
No hop cutoff, random estimate, coefficient change, or tighter alternate calculation replaces this profile.

`score` returns support, opposition, and net intervals.
`difference` cancels shared verdicts before it sums weight intervals for the same graph.
`separate_difference` subtracts net score intervals from different context graphs.
`nondominated_layers` accepts eligible candidates and groups candidates without a certified superior.
An exact equality remains a tie.
Full candidate IDs determine presentation order within each layer.

`Eligibility::Unavailable` makes scoring and comparison return an error.
If you explicitly score a rejected target, `Eligibility::Ineligible` gives inert judgments.
The layer function rejects both statuses so neither becomes a fabricated zero-score competitor.
An eligible deprecated definition has zero score and follows all active definitions in the default layers.
The caller retains unavailable candidates outside these layers with their visible status.

## Resource limits

The work budget ranges from one through ten million.
It limits expansion attempts, not matrix work or memory.
The default resource limits appear below.
The two refusal limits apply only to `Profile::ShunV1`.
A limit error makes the requested result unavailable.
It never returns a completed score with an uncertified partial upper endpoint.
`Graph::with_limits`, `score_with_limits`, and `difference_with_limits` accept explicit replacement limits.

| Resource                                                  | Default limit |
| --------------------------------------------------------- | ------------: |
| Actors                                                    |        10,000 |
| Positive graph edges                                      |       100,000 |
| Effective refusal pairs                                   |       100,000 |
| Searched elements across refusal membership tests         |    10,000,000 |
| Live prefixes across current and next stages              |       250,000 |
| Entries across live visited actor sets                    |     4,000,000 |
| Bits in either integer of each checked fraction           |        16,384 |
| Edge visits across the fixed relaxed calculation          |    10,000,000 |
| Candidate pairs in a layer calculation                    |     1,000,000 |
| Actor terms across candidate pairs in a layer calculation |    10,000,000 |

The fraction limit measures each stored or calculated fraction after an operation.
An individual integer operation can temporarily use more bits before this check.
The prefix and visited-set limits bound both live stage maps together.
Refusal membership tests iterate the shorter of the visited set and the target's refusal list.
Each element searched in the other sorted list counts as one test. Empty target lists require no tests.
The test count accumulates across committed stages and resumed work.
A failed stage leaves that count unchanged along with the lower totals and frontier.
Graph reuse must match the selected profile.
For `Profile::ShunV1`, it must also match the effective refusal relation.
For `Profile::BoundsV1`, ignored refusal data must not divide otherwise identical weighted graphs.
The library does not install an operating-system memory or CPU deadline.
The caller must bound input construction before it allocates an oversized graph.

## Independent tests and measurements

The test oracle enumerates each individual simple route without merging stages or calculating relaxed walks.
Twenty-four generated five-actor graphs test actor bounds, candidate score bounds, and candidate difference bounds at five budgets.
Thirty-two further five-actor graphs compare both profiles with the independent oracle at five budgets.
They also test that additional refusals on fixed positive rows never increase exact weights.
The shun cases cover intermediary refusals, independent routes, onward credit, retained allowances, rejected shares, and bounded membership work.
The adversarial tests cover cycles, shared verdicts, opposite verdicts, input permutation, merged-stage cost, blocked shares, zero coefficients, and resume.
They also cover unavailable candidates, negative active scores, exact ties, and transactional resource failures.
The state crate owns continuity, scope, and missing-history tests because this crate accepts their resolved output.

The measurement examples use synthetic trust assumptions and 32 candidate definitions.
Contributor graphs contain one root per 32 actors, three delegates per root, and three author destinations per delegate.
Other actors receive no starting allowance.
Hostile graphs connect every actor to every other actor with equal shares and give every actor `q=1`.
These uniform hostile rows exercise prefix growth and poor ordering coverage but understate fraction growth from varied private weights.
Public equal-share rows also create different denominators when their numbers of outgoing edges differ.
The fixed relaxed calculation must then combine fractions with different factors.
The uniform hostile measurements do not measure that public-view cost.
Weighted probes connect eight or sixteen actors with normalized positive prime weights that rotate by issuer.
Their row denominators differ, so exact matrix arithmetic must combine fractions with different factors.
Legacy scores and submission counts supply no judgments.

Each run includes graph construction, ranking, 32 candidate scores, 496 candidate differences, and the default layers.
Native peak memory is process RSS from `/usr/bin/time`.
WebAssembly memory is the module's allocated linear-memory size after the run, including its stack and allocator reserve.
These memory figures measure different allocations and cannot be compared as equal concepts.
WebAssembly times exclude module loading and use a fresh Node instance for each graph.
The raw artifact records one serial run per scenario on the ARM64 development machine.

| Scenario          |    Budget | Completed work | Strict pairs / 496 | Exact ties / 496 | Native ms | WebAssembly ms | Native RSS KiB | WebAssembly bytes |
| ----------------- | --------: | -------------: | -----------------: | ---------------: | --------: | -------------: | -------------: | ----------------: |
| Contributor 32    | 1,000,000 |             12 |                376 |              120 |     8.597 |         45.603 |          2,140 |         1,179,648 |
| Contributor 512   | 1,000,000 |            192 |                321 |              175 |    84.594 |         85.317 |          2,292 |         1,310,720 |
| Contributor 1,000 |         1 |              0 |                101 |                0 |   235.861 |        243.670 |          2,684 |         1,572,864 |
| Contributor 1,000 | 1,000,000 |            372 |                323 |              173 |   141.125 |        136.954 |          2,684 |         1,441,792 |
| Hostile 16        |     1,000 |            240 |                120 |               16 |    49.418 |        101.238 |          2,168 |         1,179,648 |
| Hostile 32        |         1 |              0 |                  0 |                0 |   123.675 |        253.866 |          2,392 |         1,310,720 |
| Hostile 32        | 1,000,000 |        493,024 |                215 |                0 | 1,922.799 |      2,797.385 |         46,680 |        23,986,176 |
| Hostile 64        | 1,000,000 |        258,048 |                135 |                0 | 1,401.127 |      2,187.452 |         32,380 |        16,711,680 |
| Hostile 128       |    50,000 |         16,256 |                135 |                0 | 1,909.726 |      2,888.640 |          8,948 |         4,784,128 |
| Weighted 8        |         1 |              0 |                  0 |               48 |   437.126 |        690.421 |          2,152 |         1,179,648 |
| Weighted 16       |         1 |              0 |                  0 |               16 | 4,597.898 |      8,119.080 |          2,296 |         1,245,184 |

The completed contributor calculations resolve every pair as a strict order or exact tie.
A one-unit budget on hostile 32 resolves no pair.
At one million units, hostile 32 proves only 215 of 496 strict comparisons and remains inexact.
Hostile 128 proves 135 strict comparisons and leaves 361 unresolved.
A hostile 512 graph returns an edge-resource error.
These results do not select a user-facing budget or prove acceptable performance for real community graphs.

Every native and WebAssembly run agrees on actor intervals, candidate net intervals, layer presentation, completed work, and arithmetic-bit measurements.
The examples compare a stable noncryptographic digest of these values and assert matching comparison counts.
Both runtimes also execute an independent eight-graph route oracle with candidate comparisons at three budgets.
The measurement evidence predates the shun profile. It does not measure refusal storage or membership work.
The weighted probes grow from 1,255 fraction bits at eight actors to 3,572 bits at sixteen actors.
The sixteen-actor probe needs 4.598 seconds natively and 8.119 seconds in WebAssembly despite zero completed expansion work.
A separate coprime-denominator test proves oracle containment and makes a 64-bit resource cap return an error.
Larger varied-weight graphs and real community graphs remain unmeasured.

Run these commands from the prototype worktree:

```sh
CARGO_TARGET_DIR=target/rank CARGO_BUILD_JOBS=2 cargo test -p jvc-rank --release --locked
CARGO_TARGET_DIR=target/rank CARGO_BUILD_JOBS=2 cargo build -p jvc-rank --release --locked --example feasibility
CARGO_TARGET_DIR=target/rank CARGO_BUILD_JOBS=2 cargo build -p jvc-rank --release --locked --example feasibility_wasm --target wasm32-unknown-unknown
CARGO_TARGET_DIR=target/rank python3 crates/jvc-rank/examples/measure.py .cache/rank-measurements-new.txt
```

The raw results are in `measurements/2026-10-11.txt`.
The script requires Node and `/usr/bin/time`.
It uses `CARGO_TARGET_DIR` or the repository's `target` directory.
It requires an explicit output path and refuses to replace an existing file.
It runs each scenario separately and makes sure that the native and WebAssembly digests match.

Run the frozen row vectors in native Rust and WebAssembly from the repository root:

```sh
node scripts/test-f64-row-parity.mjs
```

The script uses `CARGO_TARGET_DIR` and `WASM_BINDGEN`.
It compares exact float bits and unavailable outcomes with `crates/jvc-state/tests/fixtures/f64-rows-v1.json`.

## Approximate propagation

`approximate::Graph::new` canonicalizes actor, edge, and refusal order and enforces normal input values.
It rejects negative-zero root weights.
`approximate::Ranker::advance` commits complete route stages only.
`estimates` returns actor endpoints only after the full upper calculation succeeds.
These estimates remain non-certified even when exploration completes.
The separate `decisions` module consumes completed estimates for comparisons, margins, and layers.

Positive propagated products below `f64::MIN_POSITIVE` become zero, and their prefixes or terms disappear.
`flushed_terms` counts those drops, including products that round up to the smallest normal value.
Input values still reject subnormals. Accumulator corrections and signed differences keep them.
At `alpha=0`, later relaxed terms are structural zeros and cause no flushes.
The tail carries its mass through the 65 alpha factors before division, so a tiny standalone coefficient cannot erase normal mass.

`Progress::work` records initialization, route, and estimate operations, edge attempts, refusal tests, matrix visits, and flushed terms.
Initialization counts one outward-mass calculation per actor.
One route operation visits an edge or finishes a prefix.
Estimate operations aggregate a prefix, visit an edge, finish a row, add an actor term, or advance the scalar tail.
`completed_work` counts only committed expansion attempts, including repeated or refused edges.
Counters describe coarse operations, not individual machine instructions.
Graph validation, allocation, and endpoint readout also have graph-size bounds.
A `Failure` retains these counters and the latest upper progress.
Peak prefix counts also include a temporary stage that later fails.
It never returns an incomplete upper estimate.

`advance_with_operation_limit` and `estimates_with_operation_limit` cap operations within one synchronous call.
A stopped route call discards its incomplete stage. A stopped upper call discards its temporary vectors.
A later call starts fresh work from the last complete route stage.
Refusal tests count committed stages only. A failure reports the current attempt's searches without spending the retained ceiling.

Flushed drops from a discarded stage stay counted, but retries of that stage do not count the same drops again.
A failure reports the same retained `flushed_terms` as `progress()`.
For the discarded stage, this includes the largest unique count observed across its attempts.
A shorter retry never lowers that count. Other performed-work counters remain cumulative.

Upper attempts on one committed state retain their largest unique drop count, including stopped and complete attempts.
Retries and repeated estimates of that state do not add the same drops again.
A committed route stage starts a new upper record and keeps counts from earlier states.
Those earlier states can make a reused ranker's count exceed a fresh rank's count.

These functions are not resumable tasks or host cancellation APIs.
A resource error does not establish the requested budget's result, even if a retained earlier stage can still be estimated.

Run the native and Wasm oracle and regression suite from the repository root:

```sh
node scripts/test-f64-kernel-parity.mjs
```

The script uses the same `CARGO_TARGET_DIR` as other Rust commands.
It compares actor endpoint bits and all progress counters across both builds.
The test oracle enumerates rational paths independently and calculates the same 65 relaxed terms for partial stages.

## Approximate decisions and layers

`approximate::decisions::DecisionContext` binds a resolved graph and parameters to a completed ranking.
The caller must supply estimates from that graph and those parameters.
The constructor refuses incomplete upper estimates and invalid numerical data.
It supplies no host session, owned task, or application capability.

`score` adds support and opposition with Neumaier sums and keeps signed net differences, including subnormal differences.
`difference` cancels identical actor verdicts before it computes the remaining comparison mass.
Cancellation uses value identity, independent of allocation addresses.
Graph identity includes canonical actor IDs, root bits, edge destinations and share bits, refusal lists, `H`, and `alpha`.
Estimate identity adds actor endpoint bits, committed depth, and the retained flush count.
Zero signs are canonicalized for identity. Performed-work counters do not affect numerical identity.
Cloned graphs and equal completed snapshots therefore retain actor cancellation.
`separate_difference` uses both scores' upper support and opposition masses without actor cancellation.
It orders contexts by graph identity and then estimate identity, with score endpoints as the tie-breaker.
All cross-graph arithmetic uses that canonical order. Reversing arguments only reverses the resulting difference endpoints.
It sums the flushing allowances of distinct estimate snapshots, even when those snapshots share a graph.
Only contexts that satisfy `same()` merge their allowances.
That identity includes the graph, parameters, endpoint bits, depth, and flush count.
Equal cloned snapshots count once. Distinct snapshots can discard different terms, so both allowances contribute.

Margins use `factor(d) * M + F`, with compensated addition.
`factor(d)` is `max(1e-12, (2*d + 140) * 2^-52)`.
Each contributing estimate snapshot supplies `flushed_terms * 2^-1018` to `F`.
Comparisons use the maximum depth and sum the allowances after snapshot deduplication.
Zero mass establishes no lead, and the formula adds no unit mass floor.

Public margin details retain depth, factor, mass, each graph's count and allowance, combined `F`, and the final margin.
`DECISION_CONTRACT` identifies this formula as `jvc-f64-decisions-v1` for later result and cache bindings.
These values remain engineering estimates, not certified bounds.

Actual-positive support requires a lower net estimate above its margin.
Eligible-competitor potential remains possible unless structure proves no positive support or the upper net is below the negative margin.
Unresolved-pair potential uses retained judgments without assuming eligibility gates pass.
Missing estimates or history give unavailable decisions.
Threshold decisions require a positive rational input and use the inclusive lower-net test.
Out-of-range `H`, `alpha`, and thresholds return `InvalidParameters`.
A non-approximate ranking or an incomplete upper phase returns `InvalidGraph` at context construction.
The input subnormal and nonfinite guards still return `NumericUnavailable`.
The returned decision records contain their margins so later rendering need not recalculate them.

Structural zero uses roots, positive edges, alpha, simple routes, shuns, and retained judgment signs.
Its bounded search uses retained judgment signs, even when eligibility or deprecation suppresses their numerical score.
It never uses computed influence values or flush counts.
A flushed zero therefore remains possible support.
Scores retain the structural inputs and calculate this proof only when potential or presentation reads it.
Scores, comparisons, and layers do not require the proof.
Plain reachability first ignores shuns. If no blessing actor is reachable, structure proves zero.
Otherwise, a refusal-aware search merges states with the same visited set and endpoint.
`max_candidate_actor_terms` caps edge attempts in that search.
The prefix, visited-entry, and refusal-test limits also bound the proof.
If a proof reaches a limit, it returns not known zero and leaves potential possible.
It does not make a score, layer list, or selection unavailable.

`automatic_selection` requires eligibility, actual positive support, threshold acceptance, and leads over all possible eligible competitors.
Unavailable eligible potential and possible or unavailable unresolved potential block selection.
The result discloses that uniqueness depends on the known identified same-spelling inventory.
The caller must restrict its inputs to that inventory. Unknown spellings remain a separate coverage limit.
Pairs with unresolved eligibility belong only in `unresolved`, never in `entries`.
An `Eligibility::Unavailable` entry means missing eligibility evidence.
`CandidateDecisions` records the eligibility gate. Known ineligible entries have no numerical decisions, rather than unavailable decisions.
`Score::direct_reviewers()` retains the stored-definition reviewer count.
`Score::effective_direct_reviewers()` counts scoring-effective judgments and gives zero for deprecated or ineligible targets.
Callers must use the effective count for deprecated virtual details.

`nondominated_layers` accepts eligible candidates, keeps active targets before deprecated targets, and discloses unavailable entries as incomplete.
It rejects ineligible entries. Callers must filter them before constructing ranking layers.
Known deprecated entries form a retired layer without a context or numerical estimate.
The layer builder collapses comparison cycles before it computes successive layers, then orders IDs stably inside each layer.
`layers_from_comparisons` accepts a complete bounded set of validated pair decisions from different contexts.
`order_unjudged` reorders only active definitions whose reviewers are all known to have zero influence.
Presentation data retains deprecation from its matching score, so retired positions keep their ID order.
An incomplete layer list is invalid input to this helper, rather than a resource-ceiling failure.
A reviewer with zero influence still counts as a reviewer. Their judgment does not change the starting order.

The existing native/Wasm kernel script also executes the decision vectors.
They cover margin crossings, tiny residues, counted allowances, structural potential, selection gates, cycles, and presentation permutations.
The exact module uses fractions for scores and shares the route proof with the float module.

## Owned numerical tasks

An owned task retains its graph and numerical workspace.
`OwnedTask::new` accepts an immutable `Arc<Graph>`, fixed parameters, kernel limits, and an `AllocationAccount`.
It validates graph dimensions and canonical order before numerical work starts.
No session, worker protocol, job, or app capability is part of this interface.

`step(max_operations)` performs at most that many inner numerical operations.
`numerical_operations` counts initialization, route, and upper-estimate operations, including an operation that fails.
A zero bound returns an error before phase, counters, storage, or reservations change.
The host's external `yield_quantum` remains separate from this inner bound.
This interface does not yield to an event loop.

`progress()` returns the phase, retained kernel progress, and a separate pending-stage observation.
An ordinary slice retains the pending lower sums, frontier, cursor, and upper vectors.
Only complete route stages change retained lower estimates, completed expansion work, and retained refusal tests.
`last_slice_usage()` reports actual work in the latest valid call, including pending refusal searches and failed operations.
Invalid calls and cancellation preserve that observation.
Terminal progress retains the last observation after workspace release.

`flushed_terms` never moves backward within a task.
Each propagated drop is counted once because slices continue the same state without replay.
Cancellation and failure end the task and retain its counters.
A new task starts a new attempt and does not inherit a previous attempt's debits.

`result()` supplies a reference only after the entire upper calculation and endpoint readout finish.
A budget-limited ready result can still have `exploration_complete: false`.
`take_result()` rejects before mutation when no ready result exists.
On success, it moves the same weight buffer and its output reservation into `OwnedRanking` once.
A second transfer fails without changing progress or reservations.
The output charge remains until that returned owner drops.

Ready tasks retain no graph, route frontier, or upper workspace.
Cancellation, task drop, and numerical or allocation failure release all remaining owned workspace.
Repeated cancellation does not release anything twice.
Dropping a task after transfer does not release the caller's output charge.
The caller can retain an external graph reference, whose storage remains outside the task's ownership after release.

`AllocationAccount` reserves structural counts before allocation and releases them after storage drops.
A refused reservation leaves reserved counts unchanged.
Release must not fail or panic, and neither account method can call back into a task.
The account's byte coefficients must cover each category conservatively for the delivered build.
These counts model kernel ownership and do not cap operating-system memory.

| Charge | Covered storage |
| --- | --- |
| `graph_actors` | Capacity slots for actors, roots, row headers, and refusal headers |
| `graph_edges` | Positive edge capacity slots |
| `graph_refusals` | Refusal capacity slots |
| `string_bytes` | Actor ID capacity bytes |
| `indices` | Canonicalization indexes |
| `sums` | Lower sums and temporary upper vectors |
| `prefixes` | Frontier slots, map nodes, temporary keys, and transfer slots |
| `visited` | Entries in retained and temporary visited sets |
| `estimates` | Returned actor estimates |

Reservations include validation copies, pending lower sums, temporary keys, and the transfer from the map to the frontier.
The retained input graph charge includes spare vector and string capacity.
The kernel checks count overflow before calling the account.
Kernel limits and reservations are inclusive.
A ready transfer needs no second output reservation or weight copy.
The kernel does not choose host byte coefficients or admission budgets.

Graph validation, vector setup and clearing, stage transfer, and endpoint readout are bounded structural work.
They do not count as inner numerical operations.
Graph dimensions and the prefix and visited-set limits bound these phases before allocation.
A numerical slice bound alone does not establish a millisecond latency target.
Host scheduling and its measurements remain separate work.

The kernel parity script also runs the owned-task tests in native Rust and Wasm.
Those tests compare result bits and counters across slice sizes and against the synchronous kernel.
They cover invalid steps, pending stages, inclusive limits, allocation refusal, output transfer, cancellation, and release.
