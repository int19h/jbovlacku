use super::ancestors::{Ranges, Space};
use super::*;
use std::cell::{Cell, OnceCell};

mod joins;
use std::rc::Rc;

thread_local! {
    static EMPTY_CLOSURES: Rc<BTreeMap<String, Closure>> = Rc::new(BTreeMap::new());
}

fn empty_closures() -> Rc<BTreeMap<String, Closure>> {
    EMPTY_CLOSURES.with(Rc::clone)
}

/// Copy-on-write storage for a graph index. Cloning a graph copies
/// one pointer per index, so a fork or an overlay change copies no
/// index contents. A write to an index that another graph still
/// shares copies that index first; the fast path charges that copy
/// before the append runs (`EvaluatedState::fast_work`).
#[derive(Default)]
pub(crate) struct Shared<T>(Rc<T>);
impl<T> Clone for Shared<T> {
    fn clone(&self) -> Self {
        Self(Rc::clone(&self.0))
    }
}
impl<T> Shared<T> {
    pub fn new(value: T) -> Self {
        Self(Rc::new(value))
    }
    /// Whether a write would copy the index first.
    pub fn is_shared(&self) -> bool {
        Rc::strong_count(&self.0) > 1
    }
}
impl<T> std::ops::Deref for Shared<T> {
    type Target = T;
    fn deref(&self) -> &T {
        &self.0
    }
}
impl<T: Clone> std::ops::DerefMut for Shared<T> {
    fn deref_mut(&mut self) -> &mut T {
        Rc::make_mut(&mut self.0)
    }
}

#[cfg(test)]
thread_local! {
    /// Records whose predecessor count the layout charge read.
    static LAYOUT_EDGE_READS: Cell<usize> = const { Cell::new(0) };
}
#[cfg(test)]
pub(super) fn layout_edge_reads() -> usize {
    LAYOUT_EDGE_READS.with(Cell::get)
}
/// A closure mode and the stored records whose ranges a union reads.
#[cfg(test)]
pub(super) type PricedUnion = (u8, BTreeSet<String>);
#[cfg(test)]
thread_local! {
    /// While set, the IDs of each `maxima` call that names at least
    /// three distinct stored records. Each `closure` call adds at most
    /// one set: its present heads without the last present occurrence,
    /// kept if at least two distinct heads remain. That set holds every
    /// shorter prefix. Smaller unions cannot form a priced join.
    static PRICED_UNIONS: std::cell::RefCell<Option<Vec<PricedUnion>>> =
        const { std::cell::RefCell::new(None) };
}
#[cfg(test)]
pub(super) fn record_priced_unions<T>(run: impl FnOnce() -> T) -> (T, Vec<PricedUnion>) {
    let previous = PRICED_UNIONS.with(|unions| unions.replace(Some(Vec::new())));
    let value = run();
    let unions = PRICED_UNIONS
        .with(|unions| unions.replace(previous))
        .unwrap();
    (value, unions)
}
#[cfg(test)]
fn record_priced_union(mode: u8, operands: BTreeSet<String>, minimum: usize) {
    if operands.len() >= minimum {
        PRICED_UNIONS.with(|unions| {
            if let Some(unions) = unions.borrow_mut().as_mut() {
                unions.push((mode, operands));
            }
        });
    }
}
#[cfg(test)]
pub(super) use joins::{assert_priced_unions_in_scopes, builds as join_index_builds};
#[cfg(test)]
thread_local! {
    static CONSTRUCTIONS: Cell<usize> = const { Cell::new(0) };
}
#[cfg(test)]
pub(super) fn construction_count() -> usize {
    CONSTRUCTIONS.with(Cell::get)
}
#[cfg(test)]
thread_local! {
    /// Records visited by lifecycle root indexing and successor
    /// root lookups. A per-transfer scan of all records would make
    /// this grow with the square of the record count.
    static LIFECYCLE_VISITS: Cell<usize> = const { Cell::new(0) };
}
#[cfg(test)]
pub(super) fn lifecycle_visits() -> usize {
    LIFECYCLE_VISITS.with(Cell::get)
}
#[cfg(test)]
thread_local! {
    /// Ranges examined by `Graph::maxima` while merging closures.
    static MAXIMA_RANGE_VISITS: Cell<usize> = const { Cell::new(0) };
}
#[cfg(test)]
pub(super) fn maxima_range_visits() -> usize {
    MAXIMA_RANGE_VISITS.with(Cell::get)
}
#[cfg(test)]
pub(super) fn reset_maxima_range_visits() {
    MAXIMA_RANGE_VISITS.with(|count| count.set(0));
}
#[cfg(test)]
thread_local! {
    /// Work done by the inner loops the resource audit touched
    /// (lifecycle indexing and walks, maxima merges, account index
    /// lookups). The guard test compares it with charged units.
    static AUDIT_WORK: Cell<usize> = const { Cell::new(0) };
}
#[cfg(test)]
pub(crate) fn count_work(amount: usize) {
    AUDIT_WORK.with(|count| count.set(count.get() + amount));
}
#[cfg(test)]
pub(crate) fn audit_work() -> usize {
    AUDIT_WORK.with(Cell::get)
}
#[cfg(test)]
pub(crate) fn reset_audit_work() {
    AUDIT_WORK.with(|count| count.set(0));
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub(crate) struct Node {
    pub id: String,
    pub issuer: String,
    pub previous: Vec<String>,
    pub action: CompactValue,
    pub kind: String,
    pub semantic: bool,
    #[serde(deserialize_with = "Option::deserialize")]
    pub body_hash: Option<String>,
    #[serde(deserialize_with = "Option::deserialize")]
    pub body: Option<CompactValue>,
    pub body_label: String,
    pub conversions: u8,
    pub frame_reviewed: bool,
}
impl Node {
    pub fn new_with_in<T>(
        arena: arena::SharedArena,
        event: &VerifiedEnvelope,
        bytes: Option<&[u8]>,
        inspect: impl FnOnce(&BodyAvailability) -> T,
    ) -> (Self, T) {
        Self::from_parts_in(
            arena,
            event.id(),
            event.header(),
            inspect_body(event, bytes),
            inspect,
        )
    }
    pub(super) fn from_parts<T>(
        id: &str,
        header: &jvc_core::Header,
        availability: BodyAvailability,
        inspect: impl FnOnce(&BodyAvailability) -> T,
    ) -> (Self, T) {
        Self::from_parts_in(
            std::rc::Rc::new(std::cell::RefCell::new(arena::RecordArena::default())),
            id,
            header,
            availability,
            inspect,
        )
    }
    fn from_parts_in<T>(
        arena: arena::SharedArena,
        id: &str,
        header: &jvc_core::Header,
        availability: BodyAvailability,
        inspect: impl FnOnce(&BodyAvailability) -> T,
    ) -> (Self, T) {
        let kind = header.action["kind"].as_str().unwrap_or_default();
        let semantic = validate_action(header).is_ok();
        let content = inspect(&availability);
        let mut conversions = 0u8;
        let mut frame_reviewed = false;
        let (body, body_label) = match availability {
            BodyAvailability::Absent => (None, "absent".into()),
            BodyAvailability::Missing => (None, "missing".into()),
            BodyAvailability::Valid { mut body } => {
                if semantic && kind == "definition.publish" {
                    let origin = header.action["origin"].as_str().unwrap_or_default();
                    conversions = jvc_core::applicable_conversion_bits(&body);
                    frame_reviewed = jvc_core::frame_reviewed(origin, &body);
                }
                if matches!(kind, "definition.publish" | "rafsi.publish") {
                    // Content validation uses the complete body above. State needs
                    // only import provenance and the fact that content is valid.
                    let legacy = body.get_mut("legacy").map(Value::take);
                    body = Value::Object(Default::default());
                    if let Some(mut legacy) = legacy {
                        if let Some(fields) = legacy.as_object_mut() {
                            fields.retain(|key, _| {
                                matches!(key.as_str(), "source" | "record" | "attribution")
                            });
                            if let Some(record) =
                                fields.get_mut("record").and_then(Value::as_object_mut)
                            {
                                record.retain(|key, _| key == "id");
                            }
                            if let Some(attribution) =
                                fields.get_mut("attribution").and_then(Value::as_object_mut)
                            {
                                attribution.retain(|key, _| key == "author_account");
                                if let Some(account) = attribution
                                    .get_mut("author_account")
                                    .and_then(Value::as_object_mut)
                                {
                                    account.retain(|key, _| {
                                        matches!(key.as_str(), "origin" | "account" | "evidence")
                                    });
                                    if let Some(evidence) =
                                        account.get_mut("evidence").and_then(Value::as_object_mut)
                                    {
                                        evidence.retain(|key, _| key == "kind");
                                    }
                                }
                            }
                        }
                        body["legacy"] = legacy;
                    }
                }
                (Some(body), "valid".into())
            }
            BodyAvailability::Invalid { reason } => (None, format!("invalid:{reason}")),
        };
        (
            Self {
                id: id.into(),
                issuer: header.issuer.clone(),
                previous: header.previous.clone(),
                action: CompactValue::from_arena(arena.clone(), &header.action),
                kind: kind.into(),
                semantic,
                body_hash: header.content.as_ref().map(|c| c.hash.clone()),
                body: body.map(|body| CompactValue::from_arena(arena, &body)),
                body_label,
                conversions,
                frame_reviewed,
            },
            content,
        )
    }
    pub(crate) fn repack(mut self, arena: &arena::SharedArena) -> Self {
        self.action = self.action.repack(arena);
        self.body = self.body.take().map(|body| body.repack(arena));
        self
    }
}
pub(crate) use super::ancestors::IdSet;

#[derive(Clone)]
pub(crate) struct Closure {
    pub ids: IdSet,
    /// Shared so that copying a closure map (for a fork's first
    /// append) copies one pointer per closure, not its missing IDs.
    pub missing: Rc<BTreeSet<String>>,
    pub invalid: bool,
    pub resource: bool,
    mixed: bool,
}
impl Closure {
    pub fn complete(&self) -> bool {
        self.missing.is_empty() && !self.invalid && !self.resource
    }
}
/// Marks for ranges in stored mixed closures at original issuer gaps.
#[derive(Clone, Default)]
struct BoundaryCrossings {
    has_mixed: bool,
    stored: Option<Rc<[u32]>>,
}

impl BoundaryCrossings {
    fn crosses(&self, coordinate: u32) -> bool {
        self.stored
            .as_ref()
            .is_some_and(|marks| marks.binary_search(&coordinate).is_ok())
    }
}

#[derive(Default)]
struct MixedRanges {
    handles: Vec<Ranges>,
    ranges: usize,
}

impl MixedRanges {
    fn positions(&self) -> impl Iterator<Item = (u32, u32)> + '_ {
        self.handles.iter().flat_map(Ranges::positions)
    }

    fn marks(&self, space: &Space) -> Option<Rc<[u32]>> {
        #[cfg(test)]
        BOUNDARY_RANGE_VISITS.with(|visits| visits.set(visits.get() + self.ranges));
        // Both sparse buffers fit in four bytes per record. If they
        // do not, sweeping all positions visits fewer than 4R slots.
        let interval_bytes = (self.ranges as u128).checked_mul(16);
        let dense_bytes = (space.len() as u128).checked_mul(4);
        let starts = space.block_starts().skip(1);
        let mut greatest_end = 0;
        let marks: Vec<_> = if interval_bytes.zip(dense_bytes).is_some_and(|(a, b)| a <= b) {
            // Reserve the known count first. Collecting a flattened
            // iterator could grow the vector past it.
            let mut intervals = Vec::with_capacity(self.ranges);
            intervals.extend(self.positions());
            debug_assert_eq!(intervals.len(), self.ranges);
            sort_interval_starts(&mut intervals);
            let mut intervals = intervals.into_iter().peekable();
            starts
                .filter(|&gap| {
                    while let Some((_, end)) = intervals.next_if(|&(first, _)| first < gap) {
                        greatest_end = greatest_end.max(end);
                    }
                    greatest_end >= gap
                })
                .collect()
        } else {
            let mut ends = vec![0; space.len()];
            for (first, end) in self.positions() {
                let slot = &mut ends[first as usize];
                *slot = (*slot).max(end);
            }
            let mut swept = 0;
            starts
                .filter(|&gap| {
                    while swept < gap as usize {
                        greatest_end = greatest_end.max(ends[swept]);
                        swept += 1;
                    }
                    greatest_end >= gap
                })
                .collect()
        };
        (!marks.is_empty()).then(|| Rc::from(marks))
    }
}

fn mixed_range_units(ranges: usize) -> usize {
    1usize.saturating_add(ranges.saturating_mul(2))
}

/// Four stable byte passes over unsigned interval starts.
fn sort_interval_starts(intervals: &mut Vec<(u32, u32)>) {
    let mut scratch = vec![(0, 0); intervals.len()];
    #[cfg(test)]
    SPARSE_BUFFER_BYTES.with(|bytes| {
        let slots = intervals.capacity() + scratch.capacity();
        bytes.set(slots * std::mem::size_of::<(u32, u32)>());
    });
    for shift in [0, 8, 16, 24] {
        let bucket = |first: u32| ((first >> shift) & 255) as usize;
        let mut offsets = [0; 256];
        for &(first, _) in intervals.iter() {
            offsets[bucket(first)] += 1;
        }
        let mut next = 0;
        for offset in &mut offsets {
            let count = *offset;
            *offset = next;
            next += count;
        }
        for &interval in intervals.iter() {
            let offset = &mut offsets[bucket(interval.0)];
            scratch[*offset] = interval;
            *offset += 1;
        }
        std::mem::swap(intervals, &mut scratch);
    }
}

#[cfg(test)]
thread_local! {
    static BOUNDARY_RANGE_VISITS: Cell<usize> = const { Cell::new(0) };
    static BOUNDARY_UNITS: Cell<usize> = const { Cell::new(0) };
    /// Capacity of both sparse sort buffers in the last sort, in bytes.
    static SPARSE_BUFFER_BYTES: Cell<usize> = const { Cell::new(0) };
}

/// The appended-rank index cached on a graph: the appended-record
/// count it was built for, appended records by full rank, and the
/// last appended record at each insertion position.
type RankIndex = (
    usize,
    BTreeMap<(u32, String, u32), String>,
    BTreeMap<u32, String>,
);

#[derive(Clone)]
pub(crate) struct Graph {
    pub nodes: Rc<BTreeMap<String, Node>>,
    pub own: Rc<BTreeMap<String, Closure>>,
    pub structural: Rc<BTreeMap<String, Closure>>,
    pub accepted: Rc<BTreeMap<String, Closure>>,
    pub lifecycle: Shared<Lifecycle>,
    pub cutoffs: Shared<BTreeMap<String, Vec<Closure>>>,
    pub transfers: Shared<BTreeMap<String, Vec<String>>>,
    pub pending_cutoffs: Shared<BTreeSet<String>>,
    pub space: Rc<super::ancestors::Space>,
    pub ancestry: super::ancestors::AncestryBudget,
    boundary: BoundaryCrossings,
    /// Built from the positioned graph before the first admitted append.
    join_index: Option<Rc<OnceCell<joins::JoinIndex>>>,
    has_carry: bool,
    /// Cache handles for mixed closures stored since the layout was built.
    appended_mixed: Option<Shared<Vec<(String, u8)>>>,
    /// Whether every record of an issuer is complete for
    /// `local_complete`, computed in one pass at lifecycle build and
    /// kept current by appends.
    pub issuer_complete: Shared<BTreeMap<String, bool>>,
    /// Appended-rank index for fresh range counts, built once per
    /// appended-record count and reused. Rebuilding it per maxima
    /// merge made one append after many earlier appends rebuild it
    /// once per register member.
    pub rank_index: std::cell::RefCell<Option<RankIndex>>,
    /// Semantic `account.set` record IDs by account token
    /// (`origin#account`), in record order. Account evaluation reads
    /// this index instead of scanning all records per claim.
    pub account_sets: Shared<BTreeMap<String, Vec<String>>>,
    /// Per issuer, the union of missing IDs over its retained
    /// records, for account evaluation's missing-history lookup.
    pub issuer_missing: Shared<BTreeMap<String, BTreeSet<String>>>,
    /// Records appended to this state, in append order. Per state: a
    /// sibling's appends never appear here.
    pub appended_ids: Vec<String>,
    /// Fresh-layout rank of each appended record: the layout position
    /// it is inserted before (always the end of its issuer block, the
    /// only place the fast path appends), and its order among appended
    /// records inserted at that same position.
    pub appended_rank: BTreeMap<String, (u32, u32)>,
    pub budget: Cell<usize>,
    pub resource: Cell<bool>,
    pub appended: usize,
}
impl Graph {
    #[cfg(test)]
    pub fn new(nodes: impl Into<Rc<BTreeMap<String, Node>>>, limits: &Limits) -> Self {
        let nodes = nodes.into();
        let budget = limits.traversal_budget(nodes.len(), crate::predecessor_edges(&nodes));
        Self::new_with_budget(nodes, budget)
    }
    pub(crate) fn new_with_budget(nodes: Rc<BTreeMap<String, Node>>, budget: usize) -> Self {
        #[cfg(test)]
        CONSTRUCTIONS.with(|count| count.set(count.get() + 1));
        // The layout scan costs one unit per record and per predecessor
        // edge. Charge it before the scan runs, so a tiny budget refuses
        // before any layout allocation.
        // The record count is known without a walk: charge it before
        // reading the predecessor counts, then charge the edges.
        // The ancestry cap grows with the same record count.
        let records = nodes.len();
        let mut graph = Self {
            nodes,
            space: super::ancestors::Space::empty(),
            ancestry: super::ancestors::AncestryBudget::for_records(records),
            boundary: BoundaryCrossings::default(),
            join_index: None,
            has_carry: false,
            appended_mixed: None,
            issuer_complete: Shared::default(),
            rank_index: std::cell::RefCell::new(None),
            account_sets: Shared::default(),
            issuer_missing: Shared::default(),
            appended_ids: Vec::new(),
            appended_rank: BTreeMap::new(),
            own: empty_closures(),
            structural: empty_closures(),
            accepted: empty_closures(),
            lifecycle: Shared::new(Lifecycle {
                key_actor: BTreeMap::new(),
                groups: BTreeMap::new(),
                successor: BTreeMap::new(),
                suspended: BTreeMap::new(),
                retired: BTreeSet::new(),
                compromised: BTreeSet::new(),
                ignored_safe: BTreeMap::new(),
            }),
            cutoffs: Shared::default(),
            transfers: Shared::default(),
            pending_cutoffs: Shared::default(),
            budget: Cell::new(budget),
            resource: Cell::new(false),
            appended: 0,
        };
        if !graph.charge(graph.nodes.len()) {
            return graph;
        }
        #[cfg(test)]
        LAYOUT_EDGE_READS.with(|count| count.set(count.get() + graph.nodes.len()));
        let mut has_acceptance = false;
        let mut has_carry = false;
        let edges = graph
            .nodes
            .values()
            .map(|node| {
                has_acceptance |= node.semantic && node.kind == "identity.accept";
                has_carry |= joins::is_carry_candidate(node);
                node.previous.len()
            })
            .sum::<usize>();
        if !graph.charge(edges) {
            return graph;
        }
        graph.space = super::ancestors::Space::new(&graph.nodes);
        let before = graph.budget.get();
        let mut mixed = MixedRanges::default();
        graph.own = Rc::new(graph.build_cache(0, &mut mixed));
        if graph.resource.get() || graph.ancestry.failed() {
            graph.resource.set(true);
            return graph;
        }
        let own_work = before - graph.budget.get();
        let same_links = !has_acceptance;
        if same_links {
            // The three link modes are identical without acceptance events.
            // Charge the original work even when their storage is shared.
            if graph.charge(own_work) {
                graph.structural = graph.own.clone();
            }
        } else {
            graph.structural = Rc::new(graph.build_cache(1, &mut mixed));
        }
        if graph.resource.get() {
            return graph;
        }
        if graph.ancestry.failed() {
            graph.resource.set(true);
            return graph;
        }
        graph.build_lifecycle();
        if graph.resource.get() || graph.ancestry.failed() {
            graph.resource.set(true);
            return graph;
        }
        if same_links {
            if graph.charge(own_work) {
                graph.accepted = graph.own.clone();
            }
        } else {
            graph.accepted = Rc::new(graph.build_cache(2, &mut mixed));
        }
        if graph.resource.get() || graph.ancestry.failed() {
            graph.resource.set(true);
            return graph;
        }
        if !mixed.handles.is_empty() {
            let setup = graph.space.block_starts().len().saturating_mul(2);
            if !graph.charge(setup) {
                return graph;
            }
            #[cfg(test)]
            BOUNDARY_UNITS.with(|units| units.set(units.get() + setup));
            graph.boundary.has_mixed = true;
            graph.boundary.stored = mixed.marks(&graph.space);
        }
        drop(mixed);
        if has_acceptance || has_carry {
            graph.join_index = Some(Rc::new(OnceCell::new()));
            graph.has_carry = has_carry;
        }
        graph
    }

    /// Tests an insertion after the issuer's current block.
    ///
    /// This test is fast-path eligibility work over retained state. It
    /// does not take units from the work meter or from the eligibility
    /// fuel. The temporary join index costs linear work once per graph
    /// build (see `joins::JoinIndex`). The appended-closure check reads
    /// at most the records appended since the last rebuild, which the
    /// rebase limit bounds.
    pub fn splits_layout(&self, coordinate: u32, issuer: &str) -> bool {
        if self.boundary.crosses(coordinate) {
            return true;
        }
        if let Some(index) = &self.join_index {
            // The first admitted append, even at an outer end, must
            // leave an index bound to the original positioned layout.
            if index
                .get_or_init(|| joins::JoinIndex::build(self))
                .splits(coordinate)
            {
                return true;
            }
        }
        let Some(mixed) = &self.appended_mixed else {
            return false;
        };

        let mut left = (coordinate > 0).then(|| self.space.id_at_ref(coordinate - 1));
        let mut right =
            ((coordinate as usize) < self.space.len()).then(|| self.space.id_at_ref(coordinate));
        let mut left_rank = None;
        let mut right_rank = None;
        for (id, &(position, sub)) in &self.appended_rank {
            if position != coordinate {
                continue;
            }
            let rank = (self.nodes[id].issuer.as_str(), sub);
            if rank.0 <= issuer && left_rank.is_none_or(|current| rank > current) {
                left_rank = Some(rank);
                left = Some(id);
            } else if rank.0 > issuer && right_rank.is_none_or(|current| rank < current) {
                right_rank = Some(rank);
                right = Some(id);
            }
        }
        left.zip(right).is_some_and(|(left, right)| {
            mixed.iter().any(|(id, mode)| {
                let cache = if *mode == 1 {
                    &self.structural
                } else {
                    &self.accepted
                };
                let ids = &cache[id].ids;
                ids.contains(left) && ids.contains(right)
            })
        })
    }

    /// The boundary setup charge that `append_ordinary` adds when a
    /// record starts a new issuer block in a graph with mixed closures.
    /// The fast path adds it to its price check, so a short budget
    /// declines before the append starts.
    pub(crate) fn new_block_units(&self, issuer: &str) -> usize {
        if self.boundary.has_mixed
            && self.issuer_block(issuer).is_none()
            && !self
                .appended_ids
                .iter()
                .any(|id| self.nodes[id.as_str()].issuer == issuer)
        {
            2
        } else {
            0
        }
    }

    /// Whether the graph can build a join index, and whether it has.
    #[cfg(test)]
    pub(crate) fn join_index_built(&self) -> Option<bool> {
        self.join_index.as_ref().map(|index| index.get().is_some())
    }

    pub fn mixed_copy_units(&self, node: &Node) -> usize {
        self.appended_mixed
            .as_ref()
            .filter(|list| {
                list.is_shared()
                    && node
                        .previous
                        .iter()
                        .any(|id| self.structural[id].mixed || self.accepted[id].mixed)
            })
            .map_or(0, |list| list.len())
    }

    fn empty_closure(&self) -> Closure {
        Closure {
            ids: IdSet::empty(self.space.clone()),
            missing: Rc::default(),
            invalid: false,
            resource: false,
            mixed: false,
        }
    }
    /// Take `amount` units from the budget before the work runs. On
    /// exhaustion this sets the sticky `resource` flag and returns
    /// `false`; the caller stops, but a charged helper may still return
    /// an ordinary-looking value (an empty set, `false`). That value
    /// never reaches a result: every evaluation path checks `resource`
    /// before it returns, and a refusal is rebuilt from nothing the
    /// evaluation computed (`resource_unavailable` in `lib.rs`); the fast
    /// path rebuilds when `resource` is set after an append.
    ///
    /// Local appends must also pay new full-build charges when
    /// their graph or evaluator updates perform the same work.
    #[must_use]
    pub(crate) fn charge(&self, amount: usize) -> bool {
        if amount > self.budget.get() {
            self.resource.set(true);
            self.budget.set(0);
            false
        } else {
            self.budget.set(self.budget.get() - amount);
            true
        }
    }
    fn dependencies(&self, node: &Node, mode: u8) -> (Vec<String>, BTreeSet<String>, bool, bool) {
        Self::history_dependencies(&self.nodes, &self.lifecycle, node, mode)
    }

    /// The last flag says that an accepted transfer adds a parent
    /// from another issuer.
    pub(crate) fn history_dependencies(
        nodes: &BTreeMap<String, Node>,
        lifecycle: &Lifecycle,
        node: &Node,
        mode: u8,
    ) -> (Vec<String>, BTreeSet<String>, bool, bool) {
        let mut ids = Vec::new();
        let mut missing = BTreeSet::new();
        let mut invalid = false;
        let mut foreign = false;
        for id in &node.previous {
            match nodes.get(id) {
                None => {
                    missing.insert(id.clone());
                }
                Some(p) if p.issuer != node.issuer => invalid = true,
                Some(_) => ids.push(id.clone()),
            }
        }
        if mode > 0 && node.semantic && node.kind == "identity.accept" {
            let transfer = node.action.view().index("transfer");
            let transfer = transfer.as_str().unwrap_or_default();
            match nodes.get(transfer) {
                None => {
                    missing.insert(transfer.into());
                }
                Some(t)
                    if t.semantic
                        && t.kind == "identity.transfer"
                        && t.action.view().index("successor").as_str() == Some(&node.issuer) =>
                {
                    if mode == 1 || lifecycle.successor.get(&t.issuer) == Some(&node.issuer) {
                        ids.push(transfer.into());
                        foreign = t.issuer != node.issuer;
                    }
                }
                _ => invalid = true,
            }
        }
        (ids, missing, invalid, foreign)
    }
    /// Topological range unions keep ordinary linear histories compact.
    /// Charges are logical: one unit per record, per dependency edge, and
    /// per missing ID propagated, in every representation.
    fn build_cache(&self, mode: u8, mixed: &mut MixedRanges) -> BTreeMap<String, Closure> {
        let mut dependencies = BTreeMap::new();
        let mut children: BTreeMap<String, Vec<String>> = BTreeMap::new();
        let mut waiting = BTreeMap::new();
        let mut ready = BTreeSet::new();
        for (id, node) in self.nodes.as_ref() {
            let (deps, missing, invalid, foreign) = self.dependencies(node, mode);
            if !self.charge(1 + deps.len() + missing.len()) {
                return BTreeMap::new();
            }
            for dep in &deps {
                children.entry(dep.clone()).or_default().push(id.clone());
            }
            waiting.insert(id.clone(), deps.len());
            if deps.is_empty() {
                ready.insert(id.clone());
            }
            dependencies.insert(id.clone(), (deps, missing, invalid, foreign));
        }
        let mut cache: BTreeMap<String, Closure> = BTreeMap::new();
        while let Some(id) = ready.pop_first() {
            let (deps, missing, invalid, foreign) = &dependencies[&id];
            let mut work = 1 + missing.len();
            for dep in deps {
                work += 1 + cache[dep].missing.len() + cache[dep].ids.range_count();
            }
            if !self.charge(work) {
                return cache;
            }
            let sets: Vec<&IdSet> = deps.iter().map(|dep| &cache[dep].ids).collect();
            let mut c = Closure {
                ids: IdSet::combined(self.space.clone(), &sets, Some(&id)),
                missing: Rc::new(missing.clone()),
                invalid: *invalid,
                resource: false,
                mixed: *foreign,
            };
            // The cache keeps this closure: charge its storage. Past
            // the cap the build stops, as it does past the work budget.
            if !c.ids.keep(&self.ancestry) {
                return cache;
            }
            for dep in deps {
                let p = &cache[dep];
                if !p.missing.is_empty() {
                    Rc::make_mut(&mut c.missing).extend(p.missing.iter().cloned());
                }
                c.invalid |= p.invalid;
                c.resource |= p.resource;
                c.mixed |= p.mixed;
            }
            if c.mixed {
                let ranges = c.ids.range_count();
                let units = mixed_range_units(ranges);
                if !self.charge(units) {
                    return cache;
                }
                #[cfg(test)]
                BOUNDARY_UNITS.with(|total| total.set(total.get() + units));
                mixed.ranges += ranges;
                mixed.handles.push(c.ids.range_handle());
            }
            cache.insert(id.clone(), c);
            for child in children.get(&id).into_iter().flatten() {
                let count = waiting.get_mut(child).unwrap();
                *count -= 1;
                if *count == 0 {
                    ready.insert(child.clone());
                }
            }
        }
        // Remaining nodes reach a cycle. No recursive traversal is required.
        for id in self
            .nodes
            .keys()
            .filter(|id| !cache.contains_key(*id))
            .cloned()
            .collect::<Vec<_>>()
        {
            let mut c = self.empty_closure();
            if !self.charge(1) {
                return cache;
            }
            c.ids.insert(&id);
            c.invalid = true;
            if !c.ids.keep(&self.ancestry) {
                return cache;
            }
            cache.insert(id, c);
        }
        cache
    }
    /// Carry traverses immutable signed links through the same structural cache.
    pub fn closure(&self, heads: &[String], mode: u8) -> Closure {
        let cache = match mode {
            0 => &self.own,
            1 => &self.structural,
            _ => &self.accepted,
        };
        #[cfg(test)]
        {
            // Each present head reads the accumulator of the present
            // heads before it. The last present head is never read.
            let mut present: Vec<&String> =
                heads.iter().filter(|id| cache.contains_key(*id)).collect();
            present.pop();
            record_priced_union(mode, present.into_iter().cloned().collect(), 2);
        }
        let mut result = self.empty_closure();
        for id in heads {
            let Some(c) = cache.get(id) else {
                if !self.charge(1) {
                    result.resource = true;
                    break;
                }
                Rc::make_mut(&mut result.missing).insert(id.clone());
                continue;
            };
            if !self.charge(
                1 + c.missing.len()
                    + result.ids.fresh_ranges.saturating_sub(1)
                    + c.ids.fresh_ranges,
            ) {
                result.resource = true;
                break;
            }
            // The result is a temporary set, so the ancestry cap does
            // not count it. A caller that keeps it charges it.
            result.ids.union(&c.ids);
            result.ids.fresh_ranges = self.fresh_range_count(&result.ids);
            if !c.missing.is_empty() {
                Rc::make_mut(&mut result.missing).extend(c.missing.iter().cloned());
            }
            result.invalid |= c.invalid;
            result.resource |= c.resource;
        }
        result
    }
    fn build_lifecycle(&mut self) {
        // One charged pass over every record: semantic processing,
        // plus an index of each issuer's root records. The transfer
        // loop below looks a successor's roots up in this index
        // instead of scanning all records for every transfer.
        let mut roots: BTreeMap<&str, Vec<&Node>> = BTreeMap::new();
        for node in self.nodes.values() {
            if !self.charge(1) {
                return;
            }
            #[cfg(test)]
            LIFECYCLE_VISITS.with(|count| count.set(count.get() + 1));
            if node.previous.is_empty() {
                roots.entry(node.issuer.as_str()).or_default().push(node);
            }
            if !node.semantic {
                continue;
            }
            if node.kind == "identity.transfer" && self.own_complete(&node.id) {
                self.transfers
                    .entry(node.issuer.clone())
                    .or_default()
                    .push(node.id.clone());
            }
            if node.kind == "identity.compromise" {
                let mut cutoff = self.empty_closure();
                let safe: Vec<_> = node
                    .action
                    .view()
                    .index("safe")
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|v| v.as_str().map(str::to_owned))
                    .collect();
                if self.own_complete(&node.id) {
                    // A valid notice always applies. Keep only the safe entries
                    // that name strict ancestors of the notice; ignore every other
                    // entry, even an unseen one, and report them in signed order.
                    let mut ignored = Vec::new();
                    for id in safe {
                        if !self.charge(1) {
                            return;
                        }
                        if id == node.id || !self.own[&node.id].ids.contains(&id) {
                            ignored.push(id);
                            continue;
                        }
                        let c = self.closure(&[id], 0);
                        if c.resource || !self.charge(1 + c.missing.len()) {
                            return;
                        }
                        if !self.charge(
                            1 + cutoff.ids.fresh_ranges.saturating_sub(1) + c.ids.fresh_ranges,
                        ) {
                            return;
                        }
                        cutoff.ids.extend(c.ids);
                        cutoff.ids.fresh_ranges = self.fresh_range_count(&cutoff.ids);
                        if !c.missing.is_empty() {
                            Rc::make_mut(&mut cutoff.missing).extend(c.missing.iter().cloned());
                        }
                        cutoff.invalid |= c.invalid;
                        cutoff.resource |= c.resource;
                    }
                    if !ignored.is_empty() {
                        self.lifecycle.ignored_safe.insert(node.id.clone(), ignored);
                    }
                } else {
                    // A gap in the key's own history keeps the cutoff pending;
                    // apply no partial retained set.
                    if !self.charge(self.own[&node.id].missing.len()) {
                        return;
                    }
                    Rc::make_mut(&mut cutoff.missing)
                        .extend(self.own[&node.id].missing.iter().cloned());
                    cutoff.invalid |= self.own[&node.id].invalid;
                }
                // The graph keeps the cutoff: charge its storage.
                if !cutoff.ids.keep(&self.ancestry) {
                    self.resource.set(true);
                    return;
                }
                self.lifecycle.compromised.insert(node.issuer.clone());
                if !cutoff.complete() {
                    self.pending_cutoffs.insert(node.issuer.clone());
                }
                self.cutoffs
                    .entry(node.issuer.clone())
                    .or_default()
                    .push(cutoff);
            }
        }
        self.lifecycle
            .retired
            .extend(self.transfers.keys().cloned());
        for (key, transfers) in self.transfers.iter() {
            if !self.charge(1) {
                return;
            }
            if transfers.len() != 1 || self.lifecycle.compromised.contains(key) {
                continue;
            }
            let transfer = &self.nodes[&transfers[0]];
            let successor = transfer.action.view().index("successor");
            let successor = successor.as_str().unwrap_or_default();
            #[cfg(test)]
            LIFECYCLE_VISITS.with(|count| count.set(count.get() + 1));
            let first: &[&Node] = roots.get(successor).map(Vec::as_slice).unwrap_or_default();
            if first.len() != 1 {
                continue;
            }
            let acceptance = first[0];
            if acceptance.semantic
                && acceptance.kind == "identity.accept"
                && acceptance.action.view().index("transfer").as_str() == Some(&transfer.id)
                && self.own_complete(&acceptance.id)
                && key != successor
            {
                self.lifecycle
                    .successor
                    .insert(key.clone(), successor.into());
            }
        }
        // Remove every cycle and any path that enters one. Each
        // record's verdict (its path enters a cycle or not) is
        // computed once and reused, so the walks stay linear in the
        // number of successor links.
        let edges = self.lifecycle.successor.clone();
        let mut enters_cycle: BTreeMap<&str, bool> = BTreeMap::new();
        for key in edges.keys() {
            let mut path: Vec<&str> = Vec::new();
            let mut on_path: BTreeSet<&str> = BTreeSet::new();
            let mut at = key.as_str();
            let result = loop {
                if let Some(&known) = enters_cycle.get(at) {
                    break known;
                }
                if on_path.contains(at) {
                    break true;
                }
                let Some(next) = edges.get(at) else {
                    break false;
                };
                path.push(at);
                on_path.insert(at);
                if !self.charge(1) {
                    return;
                }
                #[cfg(test)]
                count_work(1);
                at = next.as_str();
            };
            for item in path {
                enters_cycle.insert(item, result);
                if result {
                    self.lifecycle.successor.remove(item);
                }
            }
        }
        let keys: BTreeSet<_> = self.nodes.values().map(|n| n.issuer.clone()).collect();
        // The predecessor of a key is the smallest issuer whose
        // successor it is (map order, as a scan would find first).
        // Resolved actors are memoized, so resolving every key stays
        // linear in the number of successor links.
        let mut predecessor: BTreeMap<&str, &str> = BTreeMap::new();
        for (key, successor) in &self.lifecycle.successor {
            predecessor
                .entry(successor.as_str())
                .or_insert(key.as_str());
        }
        let mut resolved: BTreeMap<&str, &str> = BTreeMap::new();
        let mut actors: Vec<(&String, String)> = Vec::with_capacity(keys.len());
        for key in &keys {
            let mut path: Vec<&str> = Vec::new();
            let mut on_path: BTreeSet<&str> = BTreeSet::new();
            let mut at = key.as_str();
            let actor = loop {
                if let Some(&done) = resolved.get(at) {
                    break done;
                }
                if on_path.contains(at) {
                    break at;
                }
                match predecessor.get(at) {
                    Some(parent) => {
                        path.push(at);
                        on_path.insert(at);
                        if !self.charge(1) {
                            return;
                        }
                        #[cfg(test)]
                        count_work(1);
                        at = parent;
                    }
                    None => break at,
                }
            };
            for item in path {
                resolved.insert(item, actor);
            }
            resolved.insert(key.as_str(), actor);
            actors.push((key, actor.to_string()));
        }
        drop(predecessor);
        drop(resolved);
        let lifecycle = &mut *self.lifecycle;
        for (key, actor) in actors {
            lifecycle.key_actor.insert(key.clone(), actor.clone());
            lifecycle
                .groups
                .entry(actor)
                .or_default()
                .insert(key.clone());
        }
        // Per-issuer completeness for `local_complete`, in one pass
        // over the records instead of one scan per claim.
        for (id, node) in self.nodes.as_ref() {
            let retained =
                !self.lifecycle.successor.contains_key(&node.issuer) || self.retained(id);
            if self.resource.get() {
                return;
            }
            let complete = if !retained {
                true
            } else {
                self.own_complete(id)
            };
            *self
                .issuer_complete
                .entry(node.issuer.clone())
                .or_insert(true) &= complete;
            if node.semantic && node.kind == "account.set" {
                if let (Some(origin), Some(account)) = (
                    node.action.view().index("origin").as_str(),
                    node.action.view().index("account").as_u64(),
                ) {
                    self.account_sets
                        .entry(format!("{origin}#{account}"))
                        .or_default()
                        .push(id.clone());
                }
            }
            if retained {
                let missing = &self.own[id].missing;
                if !missing.is_empty() && !self.charge(missing.len()) {
                    return;
                }
                self.issuer_missing
                    .entry(node.issuer.clone())
                    .or_default()
                    .extend(missing.iter().cloned());
            }
        }
        for (id, node) in self.nodes.as_ref() {
            if !self.own_complete(id) || self.pending_cutoffs.contains(&node.issuer) {
                let actor = self.actor(&node.issuer);
                self.lifecycle
                    .suspended
                    .entry(actor)
                    .or_default()
                    .insert(id.clone());
            }
        }
    }
    /// Range count of a set in a fresh layout. Positioned records keep
    /// their relative order, and appended records sit at their
    /// block-end ranks in append order, which is a fresh build's order
    /// for the appends the fast path admits. The count is the stored
    /// range count, minus one for each stored range whose first
    /// member's fresh predecessor is an appended member of the set,
    /// plus one for each stored range that holds both sides of an
    /// insertion point whose last appended record is not a member,
    /// plus one for each appended member whose fresh predecessor is
    /// not itself a member.
    pub fn fresh_range_count(&self, set: &IdSet) -> usize {
        // Without appended records the fresh layout is the shared one.
        // With them, a set without appended members can still have a
        // stored range that a fresh layout splits.
        if self.appended_rank.is_empty() {
            return set.range_count();
        }
        // Index appended records by rank once per state: by full
        // rank for predecessor lookups, and the last one at each
        // insertion position. The index is rebuilt only when the
        // appended-record count changes, not per merge.
        let mut cache = self.rank_index.borrow_mut();
        if cache.as_ref().map(|(len, _, _)| *len) != Some(self.appended_rank.len()) {
            #[cfg(test)]
            count_work(self.appended_rank.len());
            let mut by_rank: BTreeMap<(u32, String, u32), String> = BTreeMap::new();
            let mut last_at: BTreeMap<u32, String> = BTreeMap::new();
            for (id, &(position, sub)) in &self.appended_rank {
                let issuer = self.nodes[id].issuer.clone();
                by_rank.insert((position, issuer.clone(), sub), id.clone());
                let replace = match last_at.get(&position) {
                    None => true,
                    Some(current) => {
                        let current_issuer = &self.nodes[current.as_str()].issuer;
                        (issuer.as_str(), sub)
                            > (current_issuer.as_str(), self.appended_rank[current].1)
                    }
                };
                if replace {
                    last_at.insert(position, id.clone());
                }
            }
            *cache = Some((self.appended_rank.len(), by_rank, last_at));
        }
        let (_, by_rank, last_at) = cache.as_ref().unwrap();
        #[cfg(test)]
        count_work(set.range_count() + set.extra.len());
        Self::fresh_count(
            &self.space,
            &self.appended_rank,
            by_rank,
            last_at,
            &self.nodes,
            set,
        )
    }

    fn fresh_count(
        space: &super::ancestors::Space,
        appended_rank: &BTreeMap<String, (u32, u32)>,
        by_rank: &BTreeMap<(u32, String, u32), String>,
        last_at: &BTreeMap<u32, String>,
        nodes: &BTreeMap<String, Node>,
        set: &IdSet,
    ) -> usize {
        let mut count = set.range_count();
        // Each insertion position `p` holds appended records right
        // before layout position `p`, and `last_at[p]` is the last of
        // them, so it is the fresh predecessor of position `p`. A
        // stored range that starts at `p` does not start a fresh run
        // when that record is a member. A stored range that holds
        // both `p - 1` and `p` splits in a fresh layout when that
        // record is not a member. Members appended at `p` are counted
        // below.
        for (&p, id) in last_at {
            let Some((first, last)) = set.range_at_or_before(p) else {
                continue;
            };
            if first == p {
                if set.contains(id) {
                    count -= 1;
                }
            } else if p <= last && !set.contains(id) {
                count += 1;
            }
        }
        for id in &set.extra {
            let Some(&(position, sub)) = appended_rank.get(id) else {
                count += 1;
                continue;
            };
            let issuer = &nodes[id].issuer;
            let predecessor: Option<String> = if sub > 0 {
                by_rank
                    .get(&(position, issuer.clone(), sub - 1))
                    .map(|prior| (*prior).clone())
            } else {
                by_rank
                    .range(..(position, issuer.clone(), 0))
                    .next_back()
                    .filter(|((at, _, _), _)| *at == position)
                    .map(|(_, prior)| (*prior).clone())
                    .or_else(|| (position > 0).then(|| space.id_at(position - 1)))
            };
            if predecessor.is_none_or(|prior| !set.contains(&prior)) {
                count += 1;
            }
        }
        count
    }

    /// Position bounds of one issuer's block in the layout, if any of
    /// its records are positioned.
    pub fn issuer_block(&self, issuer: &str) -> Option<(u32, u32)> {
        self.space.block(issuer)
    }

    /// First layout position of any issuer block after the given one.
    pub fn next_block_start(&self, issuer: &str) -> u32 {
        self.space.next_block_start(issuer)
    }

    pub fn actor(&self, key: &str) -> String {
        self.lifecycle
            .key_actor
            .get(key)
            .cloned()
            .unwrap_or_else(|| key.into())
    }
    /// Append a complete ordinary event without changing any existing links.
    /// Appended IDs never enter the shared layout. They get a rank at
    /// the end of their issuer block in this state's own rank map.
    pub fn append_ordinary(&mut self, node: Node) {
        // The cap covers the record count after the append, as a full
        // build of the same records would, before any closure is charged.
        self.ancestry
            .allow_records(self.nodes.len() + usize::from(!self.nodes.contains_key(&node.id)));
        // Unions first, then the record itself: the same combine order
        // a full build uses for this record.
        let closure = |cache: &BTreeMap<String, Closure>| {
            let mut result = self.empty_closure();
            for previous in &node.previous {
                let prior = &cache[previous];
                result.ids.union(&prior.ids);
                result.ids.fresh_ranges = self.fresh_range_count(&result.ids);
                if !prior.missing.is_empty() {
                    Rc::make_mut(&mut result.missing).extend(prior.missing.iter().cloned());
                }
                result.invalid |= prior.invalid;
                result.resource |= prior.resource;
                result.mixed |= prior.mixed;
            }
            result.ids.insert(&node.id);
            result
        };
        let own = closure(&self.own);
        let own_missing = own.missing.clone();
        let shared =
            Rc::ptr_eq(&self.own, &self.structural) && Rc::ptr_eq(&self.own, &self.accepted);
        let mut own = own;
        let mut others: Vec<Closure> = Vec::new();
        if !shared {
            others.push(closure(&self.structural));
            others.push(closure(&self.accepted));
        }
        // Write the shared indexes only where the append changes them,
        // so a fork copies only what the fast path charged for
        // (`EvaluatedState::fast_work`).
        if !self.lifecycle.key_actor.contains_key(&node.issuer) {
            self.lifecycle
                .key_actor
                .insert(node.issuer.clone(), node.issuer.clone());
        }
        if !self
            .lifecycle
            .groups
            .get(&node.issuer)
            .is_some_and(|group| group.contains(&node.issuer))
        {
            self.lifecycle
                .groups
                .entry(node.issuer.clone())
                .or_default()
                .insert(node.issuer.clone());
        }
        // Register the record before counting fresh-layout ranges.
        // Appends only happen at the end of the issuer block (the
        // fast path requires the parents to cover the whole block),
        // so the rank is that block-end position and the count of
        // this issuer's records already appended there.
        let position = match self.issuer_block(&node.issuer) {
            Some((_, last)) => last + 1,
            None => self.next_block_start(&node.issuer),
        };
        let sub = self
            .appended_rank
            .iter()
            .filter(|(id, rank)| {
                rank.0 == position && self.nodes[id.as_str()].issuer == node.issuer
            })
            .count() as u32;
        self.appended_rank.insert(node.id.clone(), (position, sub));
        self.appended_ids.push(node.id.clone());
        Rc::make_mut(&mut self.nodes).insert(node.id.clone(), node.clone());
        own.ids.fresh_ranges = self.fresh_range_count(&own.ids);
        for closure in &mut others {
            closure.ids.fresh_ranges = self.fresh_range_count(&closure.ids);
        }
        // The caches keep the new closures: charge their storage at
        // fresh-layout range counts, as a full build of the same
        // records charges them.
        let mut kept = own.ids.keep(&self.ancestry);
        for closure in &mut others {
            kept &= closure.ids.keep(&self.ancestry);
        }
        if !kept {
            self.resource.set(true);
            // No closure stored for this record may read as complete.
            own.resource = true;
            for closure in &mut others {
                closure.resource = true;
            }
        }
        let extra_units = others
            .iter()
            .filter(|c| c.mixed)
            .map(|c| mixed_range_units(c.ids.fresh_ranges))
            .fold(0usize, usize::saturating_add)
            .saturating_add(
                if self.boundary.has_mixed && sub == 0 && self.issuer_block(&node.issuer).is_none()
                {
                    2
                } else {
                    0
                },
            );
        if kept && self.charge(extra_units) {
            for (mode, closure) in (1..).zip(&others) {
                if closure.mixed {
                    self.appended_mixed
                        .get_or_insert_with(Shared::default)
                        .push((node.id.clone(), mode));
                }
            }
        }
        // Insert without splitting a shared cache afterwards: mutating
        // a cache that its siblings still point at would copy it and
        // silently unshare the three modes.
        if shared {
            let empty = empty_closures();
            self.structural = empty.clone();
            self.accepted = empty;
        }
        Rc::make_mut(&mut self.own).insert(node.id.clone(), own);
        if shared {
            self.structural = self.own.clone();
            self.accepted = self.own.clone();
        } else {
            let mut others = others.into_iter();
            Rc::make_mut(&mut self.structural).insert(node.id.clone(), others.next().unwrap());
            Rc::make_mut(&mut self.accepted).insert(node.id.clone(), others.next().unwrap());
        }
        let complete =
            if self.lifecycle.successor.contains_key(&node.issuer) && !self.retained(&node.id) {
                true
            } else {
                self.own_complete(&node.id)
            };
        // An absent entry reads as complete, so only an incomplete
        // record writes.
        // A failed cap marks the graph unusable and the state rebuilds,
        // so the write is skipped then too.
        if !complete
            && !self.resource.get()
            && self.issuer_complete.get(&node.issuer) != Some(&false)
        {
            self.issuer_complete.insert(node.issuer.clone(), false);
        }
        if node.semantic && node.kind == "account.set" {
            if let (Some(origin), Some(account)) = (
                node.action.view().index("origin").as_str(),
                node.action.view().index("account").as_u64(),
            ) {
                self.account_sets
                    .entry(format!("{origin}#{account}"))
                    .or_default()
                    .push(node.id.clone());
            }
        }
        // An absent entry reads as an empty set, so only missing IDs
        // write. A fast-path record has complete parents, so it has none.
        if !own_missing.is_empty()
            && (!self.lifecycle.successor.contains_key(&node.issuer) || self.retained(&node.id))
        {
            self.issuer_missing
                .entry(node.issuer.clone())
                .or_default()
                .extend(own_missing.iter().cloned());
        }
        self.appended += 1;
    }
    pub fn own_complete(&self, id: &str) -> bool {
        self.own.get(id).is_some_and(Closure::complete)
    }
    pub fn suspended(&self, key: &str) -> bool {
        self.lifecycle.suspended.contains_key(&self.actor(key))
    }
    pub fn excluded_by_resolved(&self, id: &str) -> bool {
        let Some(node) = self.nodes.get(id) else {
            return false;
        };
        if let Some(transfers) = self.transfers.get(&node.issuer) {
            for transfer in transfers {
                if !self.charge(1) {
                    return false;
                }
                let history = &self.own[transfer];
                if history.complete() && (transfer == id || !history.ids.contains(id)) {
                    return true;
                }
            }
        }
        if let Some(cutoffs) = self.cutoffs.get(&node.issuer) {
            for cutoff in cutoffs {
                if !self.charge(1) {
                    return false;
                }
                if cutoff.complete() && !cutoff.ids.contains(id) {
                    return true;
                }
            }
        }
        false
    }
    pub fn retained(&self, id: &str) -> bool {
        let Some(node) = self.nodes.get(id) else {
            return false;
        };
        if self.pending_cutoffs.contains(&node.issuer) {
            return false;
        }
        if let Some(transfers) = self.transfers.get(&node.issuer) {
            for t in transfers {
                if !self.charge(1) {
                    return false;
                }
                if t == id || !self.own[t].ids.contains(id) {
                    return false;
                }
            }
        }
        if let Some(cutoffs) = self.cutoffs.get(&node.issuer) {
            for c in cutoffs {
                if !self.charge(1) {
                    return false;
                }
                if !c.complete() || !c.ids.contains(id) {
                    return false;
                }
            }
        }
        true
    }
    pub fn follows(&self, later: &str, earlier: &str, structural: bool) -> bool {
        later != earlier
            && if structural {
                self.structural.get(later)
            } else {
                self.accepted.get(later)
            }
            .is_some_and(|c| c.ids.contains(earlier))
    }
    /// The members of `ids` that no other member follows. A member
    /// is not a maximum exactly when another member's closure
    /// contains it. Members are grouped by closure size: a member
    /// contained in another of the same size has an identical
    /// closure (closures are transitive), so same-size elimination
    /// is an identical-closure test, and larger closures are merged
    /// into one accumulated union that smaller members are tested
    /// against. The work is linear in the stored ranges examined,
    /// not in the square of the member count.
    pub fn maxima(&self, ids: BTreeSet<String>, structural: bool) -> BTreeSet<String> {
        self.maxima_with(&ids, structural)
    }

    fn maxima_with(&self, ids: &BTreeSet<String>, structural: bool) -> BTreeSet<String> {
        let cache = if structural {
            &self.structural
        } else {
            &self.accepted
        };
        // With two operands, every read sees an empty set or one stored
        // closure. Only three or more can form a priced join.
        #[cfg(test)]
        record_priced_union(
            if structural { 1 } else { 2 },
            ids.iter()
                .filter(|id| cache.contains_key(*id))
                .cloned()
                .collect(),
            3,
        );
        let mut unknown: BTreeSet<String> = BTreeSet::new();
        let mut groups: BTreeMap<usize, Vec<(&String, &Closure)>> = BTreeMap::new();
        for id in ids {
            match cache.get(id) {
                Some(closure) => {
                    if closure.ids.fresh_ranges > 1 && !self.charge(closure.ids.fresh_ranges - 1) {
                        return BTreeSet::new();
                    }
                    groups
                        .entry(closure.ids.member_count())
                        .or_default()
                        .push((id, closure));
                }
                None => {
                    unknown.insert(id.clone());
                }
            }
        }
        let mut result = unknown;
        let mut larger = IdSet::empty(self.space.clone());
        for (_, members) in groups.iter().rev() {
            let mut candidates: Vec<(&String, &Closure)> = Vec::new();
            for &(id, closure) in members {
                if larger.fresh_ranges > 1 && !self.charge(larger.fresh_ranges - 1) {
                    return BTreeSet::new();
                }
                if !larger.contains(id) {
                    candidates.push((id, closure));
                }
            }
            if candidates.len() == 1 {
                result.insert(candidates[0].0.clone());
            } else if candidates.len() > 1 {
                // Same-size members eliminate each other only through
                // identical closures, which eliminate every member that
                // shares them.
                type Signature<'a> = (Vec<(u32, u32)>, &'a BTreeSet<String>);
                let mut signatures: BTreeMap<Signature<'_>, usize> = BTreeMap::new();
                for &(_, closure) in &candidates {
                    if !self.charge(1 + closure.ids.fresh_ranges + closure.ids.extra.len()) {
                        return BTreeSet::new();
                    }
                    *signatures
                        .entry((closure.ids.ranges().collect(), &closure.ids.extra))
                        .or_insert(0) += 1;
                }
                for (id, closure) in candidates {
                    let signature = (
                        closure.ids.ranges().collect::<Vec<(u32, u32)>>(),
                        &closure.ids.extra,
                    );
                    if signatures[&signature] < 2 {
                        result.insert((*id).clone());
                    }
                }
            }
            for (_, closure) in members {
                #[cfg(test)]
                {
                    let examined = larger.range_count() + closure.ids.range_count();
                    MAXIMA_RANGE_VISITS.with(|count| count.set(count.get() + examined));
                    count_work(examined);
                }
                // A member already inside the accumulator changes
                // nothing: skip its merge (and its charge) instead
                // of recounting an unchanged accumulator.
                if closure.ids.subset_of(&larger) {
                    if larger.fresh_ranges > 1 && !self.charge(larger.fresh_ranges - 1) {
                        return BTreeSet::new();
                    }
                    continue;
                }
                let union_work = larger
                    .fresh_ranges
                    .saturating_add(closure.ids.fresh_ranges)
                    .saturating_sub(1);
                if union_work > 0 && !self.charge(union_work) {
                    return BTreeSet::new();
                }
                // The accumulator is a temporary set: the ancestry cap
                // does not count it.
                larger.union(&closure.ids);
                // The accumulator's charge for the next merge must
                // use fresh-layout range counts, as in
                // `append_ordinary` and `closure`: appended members
                // live in `extra` with no stored ranges, but a fresh
                // layout gives them ranges.
                larger.fresh_ranges = self.fresh_range_count(&larger);
            }
        }
        result
    }
    pub fn structurally_connected(&self, root: &str, issuer: &str, event: &str) -> bool {
        if root == issuer {
            return true;
        }
        // The root issuer's records occupy one contiguous block, so
        // the closure is connected to it exactly when a stored range
        // overlaps that block or an appended member belongs to it.
        self.structural.get(event).is_some_and(|c| {
            if self
                .space
                .block(root)
                .is_some_and(|(first, last)| c.ids.intersects_positions(first, last))
            {
                return true;
            }
            if !c.ids.extra.is_empty() && !self.charge(c.ids.extra.len()) {
                return false;
            }
            c.ids
                .extra
                .iter()
                .any(|id| self.nodes[id.as_str()].issuer == root)
        })
    }
    pub fn downstream(&self, root: &str) -> BTreeSet<String> {
        // One temporary set per call, as on main. A retained memo
        // would hold one suffix per issuer (quadratic memory on a
        // successor chain), which this PR must not add.
        let mut keys = BTreeSet::new();
        let mut at = root;
        while keys.insert(at.into()) {
            match self.lifecycle.successor.get(at) {
                Some(next) => {
                    if !self.charge(1) {
                        break;
                    }
                    at = next;
                }
                None => break,
            }
        }
        #[cfg(test)]
        count_work(keys.len());
        keys
    }
    pub fn local_complete(&self, root: &str, _claim: &str) -> bool {
        let keys = self.downstream(root);
        if keys.len() > 1 && !self.charge(keys.len() - 1) {
            return false;
        }
        !keys.iter().any(|key| self.pending_cutoffs.contains(key))
            && keys
                .iter()
                .all(|key| self.issuer_complete.get(key).copied().unwrap_or(true))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn node(id: &str, issuer: &str, previous: &[&str], kind: &str) -> Node {
        Node {
            id: id.into(),
            issuer: issuer.into(),
            previous: previous.iter().map(|s| s.to_string()).collect(),
            action: CompactValue::from(&json!({"kind": kind})),
            kind: kind.into(),
            semantic: true,
            body_hash: None,
            body: None,
            body_label: "absent".into(),
            conversions: 0,
            frame_reviewed: false,
        }
    }

    fn nodes(count: usize, linear: bool) -> BTreeMap<String, Node> {
        (0..count)
            .map(|i| {
                let id = format!("jve1:{i:064x}");
                (
                    id.clone(),
                    Node {
                        id,
                        issuer: "issuer".into(),
                        previous: if linear && i > 0 {
                            vec![format!("jve1:{:064x}", i - 1)]
                        } else {
                            Vec::new()
                        },
                        action: CompactValue::from(&json!({"kind":"identity.merge"})),
                        kind: "identity.merge".into(),
                        semantic: true,
                        body_hash: None,
                        body: None,
                        body_label: "absent".into(),
                        conversions: 0,
                        frame_reviewed: false,
                    },
                )
            })
            .collect()
    }

    /// Many independent transfers to an absent successor: the
    /// lifecycle pass indexes each issuer's roots once, so the
    /// records it visits grow linearly, not with the square of the
    /// record count. A per-transfer scan of all records would visit
    /// about `count * count` records here.
    #[test]
    fn many_independent_transfers_use_indexed_successor_lookup() {
        let count = 2_000usize;
        let nodes: BTreeMap<String, Node> = (0..count)
            .map(|i| {
                let id = format!("jve1:{i:064x}");
                (
                    id.clone(),
                    Node {
                        id,
                        issuer: format!("issuer{i:05}"),
                        previous: Vec::new(),
                        action: CompactValue::from(
                            &json!({"kind":"identity.transfer","successor":"ed25519:absent"}),
                        ),
                        kind: "identity.transfer".into(),
                        semantic: true,
                        body_hash: None,
                        body: None,
                        body_label: "absent".into(),
                        conversions: 0,
                        frame_reviewed: false,
                    },
                )
            })
            .collect();
        let before = lifecycle_visits();
        let graph = Graph::new(nodes, &Limits::default());
        assert!(!graph.resource.get());
        assert!(graph.lifecycle.successor.is_empty());
        let visits = lifecycle_visits() - before;
        assert!(
            visits <= 3 * count,
            "{visits} lifecycle visits for {count} records"
        );
    }

    /// Many root judgments by one issuer on one target form one
    /// register group of unrelated heads. Maxima must stay linear
    /// in the stored ranges examined, not quadratic in the group.
    #[test]
    fn flat_register_maxima_examine_linear_ranges() {
        let count = 4_000usize;
        let mut nodes = nodes(count, false);
        for node in nodes.values_mut() {
            node.action = CompactValue::from(
                &json!({"kind":"judgment.set","target":"jve1:target","value":"bless"}),
            );
            node.kind = "judgment.set".into();
        }
        let graph = Graph::new(nodes, &Limits::default());
        assert!(!graph.resource.get());
        reset_maxima_range_visits();
        let ids: BTreeSet<String> = graph.nodes.keys().cloned().collect();
        let heads = graph.maxima(ids, false);
        assert_eq!(heads.len(), count);
        let visits = maxima_range_visits();
        assert!(
            visits <= 4 * count,
            "{visits} range visits for {count} flat heads"
        );
    }

    /// A successor chain in ascending key order: each issuer
    /// transfers to the next, whose only root accepts. Lifecycle
    /// indexing and walks must visit a linear number of records and
    /// links, in both walk directions.
    #[test]
    fn successor_chain_lifecycle_visits_stay_linear() {
        for links in [500usize, 1_000] {
            let mut nodes: BTreeMap<String, Node> = BTreeMap::new();
            let insert = |nodes: &mut BTreeMap<String, Node>,
                          i: usize,
                          issuer: &str,
                          previous: Vec<String>,
                          action: Value,
                          kind: &str| {
                let id = format!("jve1:{i:064x}");
                nodes.insert(
                    id.clone(),
                    Node {
                        id,
                        issuer: issuer.into(),
                        previous,
                        action: action.into(),
                        kind: kind.into(),
                        semantic: true,
                        body_hash: None,
                        body: None,
                        body_label: "absent".into(),
                        conversions: 0,
                        frame_reviewed: false,
                    },
                );
            };
            for i in 0..links {
                let issuer = format!("ed25519:{i:064x}");
                let next = format!("ed25519:{:064x}", i + 1);
                if i == 0 {
                    insert(
                        &mut nodes,
                        2 * i,
                        &issuer,
                        vec![],
                        json!({"kind":"identity.transfer","successor":next}),
                        "identity.transfer",
                    );
                } else {
                    let accept_id = format!("jve1:{:064x}", 2 * i - 1);
                    insert(
                        &mut nodes,
                        2 * i,
                        &issuer,
                        vec![accept_id],
                        json!({"kind":"identity.transfer","successor":next}),
                        "identity.transfer",
                    );
                }
                let accept_at = 2 * i + 1;
                insert(
                    &mut nodes,
                    accept_at,
                    &next,
                    vec![],
                    json!({"kind":"identity.accept","transfer":format!("jve1:{:064x}", 2 * i)}),
                    "identity.accept",
                );
            }
            let records = nodes.len();
            let before_visits = lifecycle_visits();
            let before_work = audit_work();
            let graph = Graph::new(nodes, &Limits::default());
            assert!(!graph.resource.get());
            assert_eq!(graph.lifecycle.successor.len(), links);
            let visits = lifecycle_visits() - before_visits + (audit_work() - before_work);
            assert!(
                visits <= 8 * records,
                "{visits} lifecycle visits for {records} records"
            );
        }
    }

    /// Downstream sets are built per call and retained nowhere:
    /// calling it for every issuer of a successor chain does
    /// exactly the work main does (the sum of the suffix lengths)
    /// and keeps no cache behind.
    #[test]
    fn downstream_work_matches_main_without_retention() {
        let links = 200usize;
        let mut nodes: BTreeMap<String, Node> = BTreeMap::new();
        let insert = |nodes: &mut BTreeMap<String, Node>,
                      i: usize,
                      issuer: &str,
                      previous: Vec<String>,
                      action: Value,
                      kind: &str| {
            let id = format!("jve1:{i:064x}");
            nodes.insert(
                id.clone(),
                Node {
                    id,
                    issuer: issuer.into(),
                    previous,
                    action: action.into(),
                    kind: kind.into(),
                    semantic: true,
                    body_hash: None,
                    body: None,
                    body_label: "absent".into(),
                    conversions: 0,
                    frame_reviewed: false,
                },
            );
        };
        for i in 0..links {
            let issuer = format!("ed25519:{i:064x}");
            let next = format!("ed25519:{:064x}", i + 1);
            if i == 0 {
                insert(
                    &mut nodes,
                    0,
                    &issuer,
                    vec![],
                    json!({"kind":"identity.transfer","successor":next}),
                    "identity.transfer",
                );
            } else {
                insert(
                    &mut nodes,
                    2 * i,
                    &issuer,
                    vec![format!("jve1:{:064x}", 2 * i - 1)],
                    json!({"kind":"identity.transfer","successor":next}),
                    "identity.transfer",
                );
            }
            insert(
                &mut nodes,
                2 * i + 1,
                &next,
                vec![],
                json!({"kind":"identity.accept","transfer":format!("jve1:{:064x}", 2 * i)}),
                "identity.accept",
            );
        }
        let graph = Graph::new(nodes, &Limits::default());
        assert!(!graph.resource.get());
        reset_audit_work();
        let mut expected = 0usize;
        for i in 0..links {
            let issuer = format!("ed25519:{i:064x}");
            let keys = graph.downstream(&issuer);
            assert_eq!(keys.len(), links + 1 - i);
            expected += keys.len();
        }
        // Exactly main's per-call work: every suffix built once,
        // nothing retained between calls.
        assert_eq!(audit_work(), expected);
        assert_eq!(expected, (links + 1) * (links + 2) / 2 - 1);
    }

    /// The unions that `maxima` merges build one temporary set, so
    /// they consume no ancestry bytes. Their range copies are charged
    /// as work: a shape whose merges fragment refuses at the work
    /// budget.
    #[test]
    fn maxima_merges_charge_work_and_no_ancestry_bytes() {
        let build = |count: usize| {
            let nodes: BTreeMap<String, Node> = (0..count)
                .map(|i| {
                    let id = format!("jve1:{i:064x}");
                    (
                        id.clone(),
                        Node {
                            id,
                            issuer: "issuer".into(),
                            previous: Vec::new(),
                            action: CompactValue::from(&json!({"kind":"identity.merge"})),
                            kind: "identity.merge".into(),
                            semantic: true,
                            body_hash: None,
                            body: None,
                            body_label: "absent".into(),
                            conversions: 0,
                            frame_reviewed: false,
                        },
                    )
                })
                .collect();
            Graph::new(nodes, &Limits::default())
        };
        // Every second record: the accumulated union fragments into
        // thousands of ranges.
        let graph = build(6_000);
        let bytes = graph.ancestry.bytes();
        let work = graph.budget.get();
        let ids: BTreeSet<String> = graph.nodes.keys().step_by(2).cloned().collect();
        let heads = graph.maxima(ids, false);
        assert_eq!(heads.len(), 3_000);
        assert_eq!(graph.ancestry.bytes(), bytes);
        assert!(graph.budget.get() < work);
        // Ten thousand such members exhaust the default work budget.
        let graph = build(20_000);
        let ids: BTreeSet<String> = graph.nodes.keys().step_by(2).cloned().collect();
        graph.maxima(ids, false);
        assert!(graph.resource.get());
        assert!(!graph.ancestry.failed());
    }

    #[test]
    fn flat_histories_share_caches_and_keep_the_logical_work_charge() {
        let count: usize = 4096;
        // Layout N, plus per cache setup N + construction N. Three
        // caches are charged (storage is shared), plus one lifecycle
        // unit per record: 8N in total.
        let work = 8 * count;
        let limits = Limits {
            traversal: Some(work),
            ..Limits::default()
        };
        let graph = Graph::new(nodes(count, false), &limits);
        assert!(!graph.resource.get());
        assert_eq!(graph.budget.get(), 0);
        assert!(Rc::ptr_eq(&graph.own, &graph.structural));
        assert!(Rc::ptr_eq(&graph.own, &graph.accepted));
        assert!(graph.own.values().all(|c| c.ids.range_count() == 1));
        let limits = Limits {
            traversal: Some(work - 1),
            ..limits
        };
        assert!(Graph::new(nodes(count, false), &limits).resource.get());
    }

    #[test]
    fn linear_histories_keep_the_logical_work_charge() {
        let count: usize = 4096;
        // Layout (2N-1). Per cache: setup (2N-1) + construction
        // (1 + 3 per chained record, including one copied range per
        // parent). Three caches charged, plus one lifecycle unit per
        // record: 18N - 10 in total.
        let work = 18 * count - 10;
        let limits = Limits {
            traversal: Some(work),
            ..Limits::default()
        };
        let graph = Graph::new(nodes(count, true), &limits);
        assert!(!graph.resource.get());
        assert_eq!(graph.budget.get(), 0);
        let limits = Limits {
            traversal: Some(work - 1),
            ..limits
        };
        assert!(Graph::new(nodes(count, true), &limits).resource.get());
    }

    #[test]
    fn linear_histories_use_one_range_past_the_old_dense_threshold() {
        let count = 70_000;
        let limits = Limits {
            traversal: Some(100_000_000),
            ..Limits::default()
        };
        let graph = Graph::new(nodes(count, true), &limits);
        assert!(!graph.resource.get());
        let last = graph.own.last_key_value().unwrap().1;
        assert_eq!(last.ids.range_count(), 1);
        assert_eq!(last.ids.iter().len(), count);
        assert!(graph.nodes.keys().all(|id| last.ids.contains(id)));
    }

    /// Naive ancestor oracle: plain set transitive closure over the same
    /// dependency rules, with no ranges involved.
    fn naive(
        nodes: &BTreeMap<String, Node>,
        graph: &Graph,
        mode: u8,
    ) -> BTreeMap<String, (BTreeSet<String>, BTreeSet<String>, bool)> {
        // Dependency edges exactly as the graph defines them.
        let deps = |node: &Node| graph.dependencies(node, mode);
        // Topologically processable records, as in construction.
        let mut done: BTreeMap<String, (BTreeSet<String>, BTreeSet<String>, bool)> =
            BTreeMap::new();
        loop {
            let mut progressed = false;
            for (id, node) in nodes {
                if done.contains_key(id) {
                    continue;
                }
                let (edges, missing, invalid, _) = deps(node);
                if edges.iter().all(|dep| done.contains_key(dep)) {
                    let mut ids = BTreeSet::from([id.clone()]);
                    let mut all_missing = missing;
                    let mut all_invalid = invalid;
                    for dep in &edges {
                        let (pids, pmissing, pinvalid) = &done[dep];
                        ids.extend(pids.iter().cloned());
                        all_missing.extend(pmissing.iter().cloned());
                        all_invalid |= *pinvalid;
                    }
                    done.insert(id.clone(), (ids, all_missing, all_invalid));
                    progressed = true;
                }
            }
            if !progressed {
                break;
            }
        }
        for id in nodes.keys() {
            done.entry(id.clone())
                .or_insert_with(|| (BTreeSet::from([id.clone()]), BTreeSet::new(), true));
        }
        done
    }

    fn assert_graph_matches_oracle(nodes: BTreeMap<String, Node>) {
        let limits = Limits {
            traversal: Some(100_000_000),
            ..Limits::default()
        };
        let graph = Graph::new(nodes.clone(), &limits);
        assert!(!graph.resource.get());
        for (mode, cache) in [
            (0u8, &graph.own),
            (1, &graph.structural),
            (2, &graph.accepted),
        ] {
            let expected = naive(&nodes, &graph, mode);
            assert_eq!(cache.len(), expected.len(), "mode {mode}");
            for (id, closure) in cache.iter() {
                let (ids, missing, invalid) = &expected[id];
                assert_eq!(
                    closure.ids.iter(),
                    ids.iter().cloned().collect::<Vec<_>>(),
                    "ids in lexical order, mode {mode} record {id}"
                );
                assert_eq!(
                    closure.ids.iter_unordered().collect::<BTreeSet<_>>(),
                    *ids,
                    "unordered ids mode {mode} record {id}"
                );
                assert_eq!(
                    &*closure.missing, missing,
                    "missing mode {mode} record {id}"
                );
                assert_eq!(closure.invalid, *invalid, "invalid mode {mode} record {id}");
                for member in ids {
                    assert!(closure.ids.contains(member));
                }
                assert!(!closure.ids.contains("jve1:absent"));
            }
        }
    }

    #[test]
    fn oracle_chains_branches_and_merges() {
        let mut map = BTreeMap::new();
        for n in [
            node("jve1:a", "one", &[], "identity.merge"),
            node("jve1:b", "one", &["jve1:a"], "identity.merge"),
            node("jve1:c", "one", &["jve1:a"], "identity.merge"),
            node("jve1:d", "one", &["jve1:b", "jve1:c"], "identity.merge"),
            node("jve1:e", "two", &[], "identity.merge"),
            node("jve1:f", "two", &["jve1:e"], "identity.merge"),
        ] {
            map.insert(n.id.clone(), n);
        }
        assert_graph_matches_oracle(map);
    }

    #[test]
    fn oracle_missing_and_cross_issuer_predecessors() {
        let mut map = BTreeMap::new();
        for n in [
            node("jve1:a", "one", &["jve1:gone"], "identity.merge"),
            node("jve1:b", "one", &["jve1:a"], "identity.merge"),
            node("jve1:c", "two", &["jve1:b"], "identity.merge"),
            node("jve1:d", "two", &["jve1:c"], "identity.merge"),
        ] {
            map.insert(n.id.clone(), n);
        }
        assert_graph_matches_oracle(map);
    }

    #[test]
    fn oracle_cycles() {
        let mut map = BTreeMap::new();
        for n in [
            node("jve1:a", "one", &["jve1:b"], "identity.merge"),
            node("jve1:b", "one", &["jve1:a"], "identity.merge"),
            node("jve1:c", "one", &["jve1:a"], "identity.merge"),
            node("jve1:d", "one", &[], "identity.merge"),
        ] {
            map.insert(n.id.clone(), n);
        }
        assert_graph_matches_oracle(map);
    }

    #[test]
    fn oracle_transfer_and_acceptance() {
        let mut transfer = node("jve1:t", "one", &["jve1:a"], "identity.transfer");
        transfer.action =
            CompactValue::from(&json!({"kind":"identity.transfer","successor":"two"}));
        let mut accept = node("jve1:x", "two", &[], "identity.accept");
        accept.action = CompactValue::from(&json!({"kind":"identity.accept","transfer":"jve1:t"}));
        let mut map = BTreeMap::new();
        for n in [
            node("jve1:a", "one", &[], "identity.merge"),
            transfer,
            accept,
            node("jve1:y", "two", &["jve1:x"], "identity.merge"),
        ] {
            map.insert(n.id.clone(), n);
        }
        assert_graph_matches_oracle(map);
    }

    #[test]
    fn oracle_compromise_cutoffs_are_complete_or_pending_as_before() {
        let mut compromise = node("jve1:k", "one", &["jve1:b"], "identity.compromise");
        compromise.action =
            CompactValue::from(&json!({"kind":"identity.compromise","safe":["jve1:a"]}));
        let mut map = BTreeMap::new();
        for n in [
            node("jve1:a", "one", &[], "definition.publish"),
            node("jve1:b", "one", &["jve1:a"], "definition.publish"),
            compromise,
        ] {
            map.insert(n.id.clone(), n);
        }
        assert_graph_matches_oracle(map.clone());
        let limits = Limits {
            traversal: Some(100_000_000),
            ..Limits::default()
        };
        let graph = Graph::new(map, &limits);
        assert!(graph.lifecycle.compromised.contains("one"));
        assert_eq!(graph.cutoffs["one"].len(), 1);
        assert!(graph.cutoffs["one"][0].ids.contains("jve1:a"));
        assert!(!graph.cutoffs["one"][0].ids.contains("jve1:b"));
    }

    #[test]
    fn oracle_layout_that_is_not_lexical_still_iterates_lexically() {
        // Issuer "alpha" holds the lexically last IDs and issuer "zeta"
        // the first, so layout order and lexical order differ.
        let mut map = BTreeMap::new();
        for n in [
            node("jve1:z1", "alpha", &[], "identity.merge"),
            node("jve1:z2", "alpha", &["jve1:z1"], "identity.merge"),
            node("jve1:a1", "zeta", &[], "identity.merge"),
            node("jve1:a2", "zeta", &["jve1:a1"], "identity.merge"),
            node("jve1:a3", "zeta", &["jve1:a2"], "identity.merge"),
        ] {
            map.insert(n.id.clone(), n);
        }
        assert_graph_matches_oracle(map);
    }

    #[test]
    fn appends_match_oracle_including_an_old_branch() {
        let mut map = BTreeMap::new();
        for n in [
            node("jve1:a", "one", &[], "identity.merge"),
            node("jve1:b", "one", &["jve1:a"], "identity.merge"),
            node("jve1:c", "one", &["jve1:a"], "identity.merge"),
            node("jve1:d", "one", &["jve1:b", "jve1:c"], "identity.merge"),
        ] {
            map.insert(n.id.clone(), n);
        }
        let limits = Limits {
            traversal: Some(100_000_000),
            ..Limits::default()
        };
        let mut graph = Graph::new(map.clone(), &limits);
        // Append to an old branch (jve1:b already has a child), not a tip.
        graph.append_ordinary(node("jve1:e", "one", &["jve1:b"], "identity.merge"));
        let closure = &graph.own["jve1:e"];
        assert_eq!(
            closure.ids.iter(),
            vec![
                "jve1:a".to_string(),
                "jve1:b".to_string(),
                "jve1:e".to_string()
            ]
        );
        assert!(closure.complete());
        // Append a chain tip on top of the branch append.
        graph.append_ordinary(node("jve1:f", "one", &["jve1:e"], "identity.merge"));
        let closure = &graph.own["jve1:f"];
        assert_eq!(
            closure.ids.iter(),
            vec![
                "jve1:a".to_string(),
                "jve1:b".to_string(),
                "jve1:e".to_string(),
                "jve1:f".to_string()
            ]
        );
        // A fresh full build of the same records agrees exactly.
        for n in [
            node("jve1:e", "one", &["jve1:b"], "identity.merge"),
            node("jve1:f", "one", &["jve1:e"], "identity.merge"),
        ] {
            map.insert(n.id.clone(), n);
        }
        let rebuilt = Graph::new(map, &limits);
        for (id, closure) in graph.own.iter() {
            let fresh = &rebuilt.own[id];
            assert_eq!(closure.ids.iter(), fresh.ids.iter(), "append {id}");
            assert_eq!(closure.missing, fresh.missing, "append missing {id}");
            assert_eq!(closure.invalid, fresh.invalid, "append invalid {id}");
        }
    }

    fn two_interleaved_chains(count: usize) -> BTreeMap<String, Node> {
        (0..count)
            .map(|i| {
                let id = format!("jve1:{i:064x}");
                let previous = (i >= 2).then(|| format!("jve1:{:064x}", i - 2));
                (
                    id.clone(),
                    Node {
                        id,
                        issuer: "issuer".into(),
                        previous: previous.into_iter().collect(),
                        action: CompactValue::from(&json!({"kind":"identity.merge"})),
                        kind: "identity.merge".into(),
                        semantic: true,
                        body_hash: None,
                        body: None,
                        body_label: "absent".into(),
                        conversions: 0,
                        frame_reviewed: false,
                    },
                )
            })
            .collect()
    }

    fn spine_and_leaves(spine: usize) -> BTreeMap<String, Node> {
        (0..spine)
            .flat_map(|i| {
                let s = format!("jve1:s{i:05}");
                let g = format!("jve1:g{i:05}");
                let spine_node = Node {
                    id: s.clone(),
                    issuer: "issuer".into(),
                    previous: (i > 0)
                        .then(|| format!("jve1:s{:05}", i - 1))
                        .into_iter()
                        .collect(),
                    action: CompactValue::from(&json!({"kind":"identity.merge"})),
                    kind: "identity.merge".into(),
                    semantic: true,
                    body_hash: None,
                    body: None,
                    body_label: "absent".into(),
                    conversions: 0,
                    frame_reviewed: false,
                };
                let leaf_node = Node {
                    id: g.clone(),
                    issuer: "issuer".into(),
                    previous: vec![s.clone()],
                    action: CompactValue::from(&json!({"kind":"identity.merge"})),
                    kind: "identity.merge".into(),
                    semantic: true,
                    body_hash: None,
                    body: None,
                    body_label: "absent".into(),
                    conversions: 0,
                    frame_reviewed: false,
                };
                [(s, spine_node), (g, leaf_node)]
            })
            .collect()
    }

    #[test]
    fn two_interleaved_chains_refuse_deterministically() {
        // Each tip closure holds about count/2 singleton ranges, so
        // retained range storage would grow with the square of the
        // record count. Both the logical budget (default) and the hard
        // ancestry byte cap (any budget) must refuse.
        let nodes = two_interleaved_chains(8_000);
        let graph = Graph::new(nodes.clone(), &Limits::default());
        assert!(graph.resource.get());
        let limits = Limits {
            traversal: Some(1_000_000_000),
            ..Limits::default()
        };
        let graph = Graph::new(nodes, &limits);
        assert!(graph.resource.get());
        assert!(graph.ancestry.failed());
        assert!(graph.ancestry.bytes() <= graph.ancestry.limit());
    }

    #[test]
    fn spine_with_a_leaf_per_step_refuses_deterministically() {
        // Leaves sort between spine records, so spine closures gain one
        // range per step. Same requirement as the interleaved chains.
        let nodes = spine_and_leaves(6_000);
        assert_eq!(nodes.len(), 12_000);
        let graph = Graph::new(nodes.clone(), &Limits::default());
        assert!(graph.resource.get());
        let limits = Limits {
            traversal: Some(1_000_000_000),
            ..Limits::default()
        };
        let graph = Graph::new(nodes, &limits);
        assert!(graph.resource.get());
        assert!(graph.ancestry.failed());
        assert!(graph.ancestry.bytes() <= graph.ancestry.limit());
    }

    fn interleaved_with_acceptance(count: usize) -> BTreeMap<String, Node> {
        let mut map = two_interleaved_chains(count);
        let mut transfer = node("jve1:transfer", "one", &[], "identity.transfer");
        transfer.action =
            CompactValue::from(&json!({"kind":"identity.transfer","successor":"two"}));
        let mut accept = node("jve1:accept", "two", &[], "identity.accept");
        accept.action =
            CompactValue::from(&json!({"kind":"identity.accept","transfer":"jve1:transfer"}));
        map.insert(transfer.id.clone(), transfer);
        map.insert(accept.id.clone(), accept);
        map
    }

    #[test]
    fn boundary_index_skips_local_ranges_even_with_an_acceptance() {
        let mut history = two_interleaved_chains(128);
        let mut accept = node("jve1:accept", "two", &[], "identity.accept");
        accept.action = CompactValue::from(&json!({
            "kind": "identity.accept", "transfer": "jve1:missing"
        }));
        history.insert(accept.id.clone(), accept);
        let foreign = node("jve1:foreign", "two", &["jve1:root"], "identity.merge");
        history.insert(foreign.id.clone(), foreign);
        history.insert(
            "jve1:root".into(),
            node("jve1:root", "one", &[], "identity.merge"),
        );

        let visits = BOUNDARY_RANGE_VISITS.with(Cell::get);
        let units = BOUNDARY_UNITS.with(Cell::get);
        let graph = Graph::new(history, &Limits::default());
        assert!(!graph.resource.get());
        assert!(
            graph.structural["jve1:accept"]
                .missing
                .contains("jve1:missing")
        );
        assert!(graph.structural["jve1:foreign"].invalid);
        assert!(!graph.boundary.has_mixed);
        assert!(graph.boundary.stored.is_none());
        assert_eq!(BOUNDARY_RANGE_VISITS.with(Cell::get), visits);
        assert_eq!(BOUNDARY_UNITS.with(Cell::get), units);
    }

    /// Six one-range mixed closures among 24 records sit exactly at the
    /// sparse bound of four bytes per record. Both buffers must hold
    /// one slot per range, so they reserve 96 bytes in all.
    #[test]
    fn sparse_boundary_buffers_reserve_one_slot_per_range() {
        let mut history = BTreeMap::new();
        let mut transfer = node("jve1:transfer", "a", &[], "identity.transfer");
        transfer.action = CompactValue::from(&json!({"kind":"identity.transfer","successor":"b"}));
        let mut accept = node("jve1:accept", "b", &[], "identity.accept");
        accept.action =
            CompactValue::from(&json!({"kind":"identity.accept","transfer":"jve1:transfer"}));
        let first = node("jve1:first", "b", &["jve1:accept"], "identity.merge");
        let second = node("jve1:second", "b", &["jve1:first"], "identity.merge");
        for record in [transfer, accept, first, second] {
            history.insert(record.id.clone(), record);
        }
        for i in 0..20 {
            let root = node(&format!("jve1:z{i:02}"), "z", &[], "identity.merge");
            history.insert(root.id.clone(), root);
        }
        SPARSE_BUFFER_BYTES.with(|bytes| bytes.set(0));
        let graph = Graph::new(history, &Limits::default());
        assert!(!graph.resource.get());
        assert!(graph.boundary.has_mixed);
        let bytes = SPARSE_BUFFER_BYTES.with(Cell::get);
        assert_eq!(bytes, 6 * 16);
        assert!(bytes <= 4 * graph.space.len());
    }

    #[test]
    fn boundary_index_charges_exact_mixed_ranges_and_block_count() {
        // The same transfer exercises a dense sweep and a sparse sort.
        for records in [2, 128] {
            for separated in [false, true] {
                let mut history = interleaved_with_acceptance(records);
                if separated {
                    history.insert(
                        "jve1:gap".into(),
                        node("jve1:gap", "orphan", &[], "identity.merge"),
                    );
                }
                let visits = BOUNDARY_RANGE_VISITS.with(Cell::get);
                let units = BOUNDARY_UNITS.with(Cell::get);
                let open = 1_000_000;
                let limits = Limits {
                    traversal: Some(open),
                    ..Limits::default()
                };
                let graph = Graph::new(history.clone(), &limits);
                assert!(!graph.resource.get());
                assert!(graph.boundary.has_mixed);
                let ranges = if separated { 4 } else { 2 };
                let blocks = if separated { 4 } else { 3 };
                assert_eq!(BOUNDARY_RANGE_VISITS.with(Cell::get) - visits, ranges);
                assert_eq!(
                    BOUNDARY_UNITS.with(Cell::get) - units,
                    2 + 2 * ranges + 2 * blocks
                );
                assert_eq!(graph.boundary.stored.is_none(), separated);
                if !separated {
                    assert_eq!(
                        graph.boundary.stored.as_deref(),
                        Some(&[graph.next_block_start("one")][..])
                    );
                }
                let total = open - graph.budget.get();
                let visits = BOUNDARY_RANGE_VISITS.with(Cell::get);
                let short = Graph::new(
                    history,
                    &Limits {
                        traversal: Some(total - 1),
                        ..limits
                    },
                );
                assert!(short.resource.get());
                assert!(short.boundary.stored.is_none());
                assert_eq!(BOUNDARY_RANGE_VISITS.with(Cell::get), visits);
            }
        }
    }

    #[test]
    fn boundary_index_ignores_singletons_stored_for_structural_cycles() {
        let a_transfer = "jve1:a-transfer";
        let b_transfer = "jve1:b-transfer";
        let mut history = BTreeMap::new();
        for (issuer, other, accept, transfer, other_transfer) in [
            ("one", "two", "jve1:a-accept", a_transfer, b_transfer),
            ("two", "one", "jve1:b-accept", b_transfer, a_transfer),
        ] {
            let mut root = node(accept, issuer, &[], "identity.accept");
            root.action =
                CompactValue::from(&json!({"kind": "identity.accept", "transfer": other_transfer}));
            history.insert(root.id.clone(), root);
            let mut tail = node(transfer, issuer, &[accept], "identity.transfer");
            tail.action =
                CompactValue::from(&json!({"kind": "identity.transfer", "successor": other}));
            history.insert(tail.id.clone(), tail);
        }
        let visits = BOUNDARY_RANGE_VISITS.with(Cell::get);
        let graph = Graph::new(history, &Limits::default());
        assert!(!graph.resource.get());
        assert!(
            graph
                .structural
                .values()
                .all(|c| c.invalid && c.ids.range_count() == 1 && !c.mixed)
        );
        assert!(!graph.boundary.has_mixed);
        assert_eq!(BOUNDARY_RANGE_VISITS.with(Cell::get), visits);
    }

    #[test]
    fn boundary_index_uses_current_neighbors_of_appended_closures() {
        let mut accept = node("jve1:accept", "a", &[], "identity.accept");
        accept.action =
            CompactValue::from(&json!({"kind": "identity.accept", "transfer": "jve1:transfer"}));
        let mut transfer = node("jve1:transfer", "d", &[], "identity.transfer");
        transfer.action =
            CompactValue::from(&json!({"kind": "identity.transfer", "successor": "a"}));
        let root = node("jve1:root", "a", &[], "identity.merge");
        let history = [accept, transfer, root]
            .into_iter()
            .map(|n| (n.id.clone(), n))
            .collect::<BTreeMap<_, _>>();
        let left = node(
            "jve1:left",
            "a",
            &["jve1:accept", "jve1:root"],
            "identity.merge",
        );
        let limits = Limits::default();
        let mut graph = Graph::new(history.clone(), &limits);
        let gap = graph.next_block_start("a");
        assert!(graph.boundary.has_mixed);
        assert!(graph.boundary.stored.is_none());
        assert!(!graph.splits_layout(gap, "b"));
        graph.append_ordinary(left.clone());
        assert!(graph.splits_layout(gap, "b"));
        assert!(!graph.splits_layout(0, "0"));
        assert!(!graph.splits_layout(graph.space.len() as u32, "z"));

        let mut graph = Graph::new(history, &limits);
        assert!(!graph.splits_layout(gap, "c"));
        graph.append_ordinary(node("jve1:between", "c", &[], "identity.merge"));
        graph.append_ordinary(left);
        assert!(!graph.splits_layout(gap, "b"));
        assert!(!graph.splits_layout(gap, "c"));
    }

    #[test]
    fn cap_failure_in_the_accepted_cache_is_a_resource_failure() {
        // Three real caches (an acceptance exists) keep three copies of
        // each fragmented closure. At this size the accepted cache
        // crosses the byte cap;
        // the graph must report resource exhaustion, and no accepted
        // closure built after the failed charge may be complete.
        let limits = Limits {
            traversal: Some(1_000_000_000),
            ..Limits::default()
        };
        let graph = Graph::new(interleaved_with_acceptance(3_600), &limits);
        assert!(graph.ancestry.failed());
        assert!(graph.resource.get());
        assert!(!graph.boundary.has_mixed);
        let graph = Graph::new(interleaved_with_acceptance(2_000), &limits);
        assert!(!graph.ancestry.failed());
        assert!(!graph.resource.get());
    }

    #[test]
    fn work_exhaustion_in_the_accepted_cache_skips_the_boundary_index() {
        let open = Limits {
            traversal: Some(10_000),
            ..Limits::default()
        };
        for history in [nodes(2, true), interleaved_with_acceptance(4)] {
            let graph = Graph::new(history.clone(), &open);
            assert!(!graph.resource.get());
            let acceptance = history.values().any(|n| n.kind == "identity.accept");
            assert_eq!(graph.boundary.has_mixed, acceptance);
            let setup = if acceptance {
                2 * graph.space.block_starts().len()
            } else {
                0
            };
            let work = open.traversal.unwrap() - graph.budget.get();
            let visits = BOUNDARY_RANGE_VISITS.with(Cell::get);
            let tight = Limits {
                traversal: Some(work - setup - 1),
                ..Limits::default()
            };
            let graph = Graph::new(history, &tight);
            assert!(graph.resource.get());
            assert!(!graph.boundary.has_mixed);
            assert_eq!(BOUNDARY_RANGE_VISITS.with(Cell::get), visits);
        }
    }

    #[test]
    fn append_past_the_cap_marks_the_graph_and_closure_unavailable() {
        let limits = Limits {
            traversal: Some(1_000_000_000),
            ..Limits::default()
        };
        let mut graph = Graph::new(interleaved_with_acceptance(3_425), &limits);
        assert!(!graph.resource.get());
        // A chain tip carries about 1,712 ranges. A record appended
        // on it keeps a closure of as many ranges in each of the three
        // caches, which crosses the remaining cap headroom plus the
        // appended record's own allowance.
        let tip_a = format!("jve1:{:064x}", 3_423usize);
        graph.append_ordinary(node("jve1:appended", "issuer", &[&tip_a], "judgment.set"));
        assert!(graph.ancestry.failed());
        assert!(graph.resource.get());
        assert!(!graph.own["jve1:appended"].complete());
    }

    /// The cap covers the record count, and an append raises it by
    /// one record's allowance before its closures are charged. Near
    /// the cap, an append refuses exactly when a full build of the
    /// same records refuses.
    #[test]
    fn the_cap_grows_with_appends_as_with_a_full_build() {
        use crate::ancestors::{ANCESTRY_CAP_PER_RECORD, ancestry_cap};
        let limits = Limits {
            traversal: Some(1_000_000_000),
            ..Limits::default()
        };
        for count in 3_423..3_427 {
            let nodes = interleaved_with_acceptance(count);
            let records = nodes.len();
            let graph = Graph::new(nodes.clone(), &limits);
            assert_eq!(graph.ancestry.limit(), ancestry_cap(records));
            let appended = node(
                "jve1:appended",
                "issuer",
                &[&format!("jve1:{:064x}", count - 2)],
                "judgment.set",
            );
            let mut fork = graph.clone();
            fork.append_ordinary(appended.clone());
            assert_eq!(
                fork.ancestry.limit(),
                ancestry_cap(records) + ANCESTRY_CAP_PER_RECORD
            );
            let mut full_nodes = nodes;
            full_nodes.insert(appended.id.clone(), appended);
            let full = Graph::new(full_nodes, &limits);
            assert_eq!(full.ancestry.limit(), fork.ancestry.limit());
            assert_eq!(
                fork.ancestry.failed(),
                full.ancestry.failed(),
                "count {count}"
            );
            if !full.ancestry.failed() {
                assert_eq!(fork.ancestry.bytes(), full.ancestry.bytes());
            }
        }
    }

    #[test]
    fn sibling_clones_have_independent_cap_accounting() {
        let limits = Limits {
            traversal: Some(1_000_000_000),
            ..Limits::default()
        };
        let graph = Graph::new(interleaved_with_acceptance(3_425), &limits);
        assert!(!graph.resource.get());
        let mut fork_a = graph.clone();
        let fork_b = graph.clone();
        let tip_a = format!("jve1:{:064x}", 3_423usize);
        fork_a.append_ordinary(node("jve1:appended", "issuer", &[&tip_a], "judgment.set"));
        assert!(fork_a.resource.get());
        // The sibling and the parent keep their own accounting and
        // their closures stay correct.
        assert!(!fork_b.resource.get());
        assert!(!fork_b.ancestry.failed());
        assert!(!graph.ancestry.failed());
        let last = format!("jve1:{:064x}", 3_424usize);
        let first = format!("jve1:{:064x}", 0usize);
        assert!(fork_b.own[&last].ids.contains(&first));
        assert!(fork_b.own[&last].complete());
    }

    #[test]
    fn zero_budget_refuses_before_layout() {
        let limits = Limits {
            traversal: Some(0),
            ..Limits::default()
        };
        let before = layout_edge_reads();
        let graph = Graph::new(nodes(64, true), &limits);
        assert!(graph.resource.get());
        assert!(graph.own.is_empty());
        // The record count is charged before any predecessor count is read.
        assert_eq!(layout_edge_reads(), before);
        let limits = Limits {
            traversal: Some(64),
            ..Limits::default()
        };
        let graph = Graph::new(nodes(64, true), &limits);
        assert!(graph.resource.get());
        assert_eq!(layout_edge_reads(), before + 64);
    }
}
