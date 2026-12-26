//! Exact ancestry as intervals over a topological layout.
//!
//! Every record gets one layout position. Records of one issuer occupy a
//! contiguous block, and a record always follows its same-issuer
//! predecessors inside that block. A closure is then a sorted list of
//! disjoint position ranges: a plain chain history is one range, and a
//! closure that reaches another issuer through an acceptance is two.
//! Storage grows with the number of ranges, not with the square of the
//! record count.

use super::graph::Node;
use std::cell::Cell;
use std::collections::{BTreeMap, BTreeSet};
use std::rc::Rc;

#[cfg(test)]
thread_local! {
    static UNION_COVER_VISITS: Cell<usize> = const { Cell::new(0) };
}

#[cfg(test)]
pub(super) fn union_cover_visits() -> usize {
    UNION_COVER_VISITS.with(Cell::get)
}

#[cfg(test)]
pub(super) fn reset_union_cover_visits() {
    UNION_COVER_VISITS.with(|count| count.set(0));
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Range {
    first: u32,
    last: u32,
}

/// Fixed part of the ancestry byte cap.
pub const ANCESTRY_CAP_BASE: usize = 64 * 1024 * 1024;

/// Part of the ancestry byte cap that each record adds.
pub const ANCESTRY_CAP_PER_RECORD: usize = 1024;

/// Hard cap on the range storage of the closures that the graph keeps
/// (the closures in the ancestry caches and the compromise cutoffs),
/// counted as in a fresh full build, for a history of `records`
/// records:
/// `ANCESTRY_CAP_BASE + ANCESTRY_CAP_PER_RECORD * records`.
///
/// The cap counts what `stored_bytes` gives for each closure that the
/// graph keeps, at the closure's range count in a fresh full build of
/// the same records. A live state keeps its original layout and holds
/// appended records separately, so a live closure can hold a different
/// number of ranges. A live append still charges each new closure at
/// its fresh-layout count, so a live state and a restored state count
/// the same total. A closure with at most one range is stored inline
/// and counts nothing, so union steps, predecessor counts, `maxima` calls and
/// other temporary sets do not consume the cap. A history consumes it
/// only through closures with more than one range: about 8 bytes for
/// each range that a kept closure holds.
///
/// The value is computed in 64-bit arithmetic, so it is the same in
/// native and Wasm builds up to the largest `usize`. On a 32-bit
/// target it stops at `usize::MAX` (4 GiB minus 1 byte) from 4,128,768
/// records. The counted bytes are range storage that the state keeps,
/// so a 32-bit build runs out of memory before its count can reach
/// that value. The clamp never changes a result.
pub fn ancestry_cap(records: usize) -> usize {
    let cap = (ANCESTRY_CAP_BASE as u64)
        .saturating_add((records as u64).saturating_mul(ANCESTRY_CAP_PER_RECORD as u64));
    usize::try_from(cap).unwrap_or(usize::MAX)
}

/// Bytes that the cap counts for a kept closure with `ranges` ranges
/// in a fresh layout: nothing for an inline closure (zero or one
/// range), and a shared header plus 8 bytes per range otherwise.
pub(crate) fn stored_bytes(ranges: usize) -> usize {
    if ranges < 2 {
        0
    } else {
        ranges.saturating_mul(std::mem::size_of::<Range>()) + 16
    }
}

/// Per-state cap accounting. Each evaluated state owns one budget.
/// Cloning a state copies the counters by value, so work in one fork
/// or sibling never consumes another state's cap or sets its failure.
#[derive(Clone)]
pub(crate) struct AncestryBudget {
    bytes: Cell<usize>,
    limit: Cell<usize>,
    failed: Cell<bool>,
}

impl Default for AncestryBudget {
    fn default() -> Self {
        Self::for_records(0)
    }
}

impl AncestryBudget {
    #[cfg(test)]
    pub fn new() -> Self {
        Self::default()
    }

    /// A budget whose cap is `ancestry_cap(records)`.
    pub fn for_records(records: usize) -> Self {
        Self {
            bytes: Cell::new(0),
            limit: Cell::new(ancestry_cap(records)),
            failed: Cell::new(false),
        }
    }

    /// Raise the cap to `ancestry_cap(records)`, when a record is
    /// appended to the history this budget covers. The cap never
    /// falls, and a failure stays a failure.
    pub fn allow_records(&self, records: usize) {
        self.limit.set(self.limit.get().max(ancestry_cap(records)));
    }

    #[cfg(test)]
    pub fn limit(&self) -> usize {
        self.limit.get()
    }

    pub fn charge(&self, bytes: usize) -> bool {
        if self.failed.get() || bytes > self.limit.get().saturating_sub(self.bytes.get()) {
            self.failed.set(true);
            false
        } else {
            self.bytes.set(self.bytes.get() + bytes);
            true
        }
    }

    pub fn failed(&self) -> bool {
        self.failed.get()
    }

    pub fn bytes(&self) -> usize {
        self.bytes.get()
    }

    /// Restore a saved byte total, as after a checkpoint. A total
    /// past the cap is a failure, exactly as if the charges had run.
    pub fn restore_bytes(&self, bytes: usize) {
        self.bytes.set(bytes);
        if bytes > self.limit.get() {
            self.failed.set(true);
        }
    }
}

/// Sorted disjoint ranges. One range is stored inline; more share an
/// exact-size `Rc` slice, so the storage of a kept closure is its
/// range count times 8 bytes plus the `Rc` header.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum Ranges {
    Empty,
    One(Range),
    Many(Rc<[Range]>),
}

impl Ranges {
    pub fn positions(&self) -> impl Iterator<Item = (u32, u32)> + '_ {
        self.as_slice()
            .iter()
            .map(|range| (range.first, range.last))
    }

    fn as_slice(&self) -> &[Range] {
        match self {
            Ranges::Empty => &[],
            Ranges::One(range) => std::slice::from_ref(range),
            Ranges::Many(ranges) => ranges,
        }
    }

    fn from_sorted(sorted: Vec<Range>) -> Self {
        match sorted.len() {
            0 => Ranges::Empty,
            1 => Ranges::One(sorted[0]),
            _ => Ranges::Many(Rc::from(sorted)),
        }
    }

    /// Merge two sorted range lists and one optional extra position.
    fn combine(left: &Ranges, right: &Ranges, extra: Option<u32>) -> Ranges {
        let (a, b) = (left.as_slice(), right.as_slice());
        if a.is_empty() && b.is_empty() {
            return match extra {
                Some(position) => Ranges::One(Range {
                    first: position,
                    last: position,
                }),
                None => Ranges::Empty,
            };
        }
        let mut merged: Vec<Range> = Vec::with_capacity(a.len() + b.len() + 1);
        let (mut i, mut j) = (0, 0);
        let mut pending = extra.map(|position| Range {
            first: position,
            last: position,
        });
        let push = |range: Range, merged: &mut Vec<Range>| {
            if let Some(last) = merged.last_mut() {
                if range.first <= last.last.saturating_add(1) {
                    last.last = last.last.max(range.last);
                    return;
                }
            }
            merged.push(range);
        };
        loop {
            let next = match (a.get(i), b.get(j), pending) {
                (Some(x), Some(y), _) if x.first <= y.first => {
                    i += 1;
                    Some(*x)
                }
                (_, Some(y), _) => {
                    j += 1;
                    Some(*y)
                }
                (Some(x), None, _) => {
                    i += 1;
                    Some(*x)
                }
                (None, None, Some(range)) => {
                    pending = None;
                    Some(range)
                }
                (None, None, None) => None,
            };
            // The extra position must enter in sorted order, not last.
            let next = match (next, pending) {
                (Some(range), Some(single)) if single.first < range.first => {
                    // The single sorts before the range: merge it now
                    // and keep the range for the next step.
                    push(single, &mut merged);
                    pending = None;
                    Some(range)
                }
                (value, _) => value,
            };
            match next {
                Some(range) => push(range, &mut merged),
                None => break,
            }
        }
        Ranges::from_sorted(merged)
    }

    pub fn contains(&self, position: u32) -> bool {
        let ranges = self.as_slice();
        let index = ranges.partition_point(|range| range.first <= position);
        index > 0 && position <= ranges[index - 1].last
    }
}

/// Immutable layout shared by every closure in one graph. It is built
/// once per graph construction and never changes afterwards. Records
/// appended to a state live in that state's own extension (the `extra`
/// set on each closure), never in this shared layout, so a sibling
/// fork's appends are invisible here.
pub(crate) struct Space {
    index: BTreeMap<String, u32>,
    ids: Vec<String>,
    /// Layout position bounds of each issuer's block. Blocks are
    /// contiguous and ordered by issuer, so this also answers the
    /// first block after any issuer.
    blocks: BTreeMap<String, (u32, u32)>,
}

impl Space {
    pub fn new(nodes: &BTreeMap<String, Node>) -> Rc<Self> {
        let mut by_issuer: BTreeMap<&str, Vec<&str>> = BTreeMap::new();
        for node in nodes.values() {
            by_issuer
                .entry(node.issuer.as_str())
                .or_default()
                .push(node.id.as_str());
        }
        let mut index: BTreeMap<String, u32> = BTreeMap::new();
        let mut ids: Vec<String> = Vec::with_capacity(nodes.len());
        let mut blocks: BTreeMap<String, (u32, u32)> = BTreeMap::new();
        for (issuer, members) in by_issuer {
            let member_set: BTreeSet<&str> = members.iter().copied().collect();
            let mut children: BTreeMap<&str, Vec<&str>> = BTreeMap::new();
            let mut waiting: BTreeMap<&str, usize> = BTreeMap::new();
            let mut ready: BTreeSet<&str> = BTreeSet::new();
            for &id in &members {
                let node = &nodes[id];
                let mut count = 0;
                for previous in &node.previous {
                    if member_set.contains(previous.as_str()) && nodes.contains_key(previous) {
                        children.entry(previous.as_str()).or_default().push(id);
                        count += 1;
                    }
                }
                waiting.insert(id, count);
                if count == 0 {
                    ready.insert(id);
                }
            }
            let mut ordered: Vec<&str> = Vec::with_capacity(members.len());
            while let Some(id) = ready.pop_first() {
                ordered.push(id);
                for child in children.get(id).into_iter().flatten() {
                    let count = waiting.get_mut(child).unwrap();
                    *count -= 1;
                    if *count == 0 {
                        ready.insert(child);
                    }
                }
            }
            // Records in or below a cycle keep lexical order at the block end.
            let placed: BTreeSet<&str> = ordered.iter().copied().collect();
            for &id in &members {
                if !placed.contains(id) {
                    ordered.push(id);
                }
            }
            let first = ids.len() as u32;
            for id in ordered {
                index.insert(id.to_string(), ids.len() as u32);
                ids.push(id.to_string());
            }
            blocks.insert(issuer.to_string(), (first, ids.len() as u32 - 1));
        }
        Rc::new(Self { index, ids, blocks })
    }

    pub fn empty() -> Rc<Self> {
        Rc::new(Self {
            index: BTreeMap::new(),
            ids: Vec::new(),
            blocks: BTreeMap::new(),
        })
    }

    /// Layout bounds of one issuer's block, if it has records.
    pub(crate) fn block(&self, issuer: &str) -> Option<(u32, u32)> {
        self.blocks.get(issuer).copied()
    }

    pub fn block_starts(&self) -> impl ExactSizeIterator<Item = u32> + '_ {
        self.blocks.values().map(|&(first, _)| first)
    }

    /// First layout position of any block after the given issuer.
    pub(crate) fn next_block_start(&self, issuer: &str) -> u32 {
        use std::ops::Bound;
        self.blocks
            .range::<str, _>((Bound::Excluded(issuer), Bound::Unbounded))
            .next()
            .map(|(_, &(first, _))| first)
            .unwrap_or_else(|| self.ids.len() as u32)
    }

    pub(crate) fn position(&self, id: &str) -> Option<u32> {
        self.index.get(id).copied()
    }

    pub fn len(&self) -> usize {
        self.ids.len()
    }

    pub(crate) fn id_at(&self, position: u32) -> String {
        self.id_at_ref(position).to_owned()
    }

    pub(crate) fn id_at_ref(&self, position: u32) -> &str {
        &self.ids[position as usize]
    }
}

/// A set of record IDs stored as layout ranges, plus an `extra` set
/// for records appended to this state (they have no shared-layout
/// position). `fresh_ranges` is the range count this set's members
/// would have in a fresh layout; the graph maintains it after every
/// construction so cap charges match a full build exactly.
#[derive(Clone)]
pub(crate) struct IdSet {
    space: Rc<Space>,
    ranges: Ranges,
    pub extra: BTreeSet<String>,
    pub fresh_ranges: usize,
}

impl IdSet {
    pub fn empty(space: Rc<Space>) -> Self {
        Self {
            space,
            ranges: Ranges::Empty,
            extra: BTreeSet::new(),
            fresh_ranges: 0,
        }
    }

    /// Union of the given sets plus one optional record. A record
    /// with no layout position joins the `extra` set instead. The
    /// result is not charged: a caller that keeps it calls `keep`.
    pub fn combined(space: Rc<Space>, sets: &[&IdSet], own: Option<&str>) -> Self {
        let mut result = Self::empty(space);
        for set in sets {
            result.union(set);
        }
        if let Some(id) = own {
            result.insert(id);
        }
        result
    }

    pub fn contains(&self, id: &str) -> bool {
        self.extra.contains(id)
            || self
                .space
                .position(id)
                .is_some_and(|position| self.ranges.contains(position))
    }

    /// Charge the cap for keeping this set, at its fresh-layout range
    /// count. Past the cap the set keeps no ranges and the budget
    /// reports the failure.
    pub fn keep(&mut self, budget: &AncestryBudget) -> bool {
        if budget.failed() || !budget.charge(stored_bytes(self.fresh_ranges)) {
            self.ranges = Ranges::Empty;
            self.fresh_ranges = 0;
            return false;
        }
        true
    }

    pub fn insert(&mut self, id: &str) {
        match self.space.position(id) {
            Some(position) => {
                self.ranges = Ranges::combine(&self.ranges, &Ranges::Empty, Some(position));
            }
            None => {
                self.extra.insert(id.to_string());
            }
        }
        self.fresh_ranges = self.range_count();
    }

    pub fn union(&mut self, other: &IdSet) {
        self.ranges = Ranges::combine(&self.ranges, &other.ranges, None);
        self.extra.extend(other.extra.iter().cloned());
        self.fresh_ranges = self.range_count();
    }

    pub fn extend(&mut self, other: IdSet) {
        self.union(&other);
    }

    /// True when every member of this set is also a member of
    /// `other`. Ranges are merge-scanned once; appended members go
    /// through membership tests.
    pub fn subset_of(&self, other: &IdSet) -> bool {
        let mine = self.ranges.as_slice();
        let theirs = other.ranges.as_slice();
        let mut index = 0;
        for range in mine {
            while index < theirs.len() && theirs[index].last < range.first {
                index += 1;
            }
            if index >= theirs.len()
                || theirs[index].first > range.first
                || theirs[index].last < range.last
            {
                return false;
            }
        }
        self.extra.iter().all(|id| other.contains(id))
    }

    /// True when the union of the given sets covers every position in
    /// `[first, last]`. One merge pass over the parents' sorted range
    /// lists: each range is examined once, so the work is linear in
    /// the total range count. Callers charge that bound first.
    pub fn union_covers(sets: &[&IdSet], first: u32, last: u32) -> bool {
        if first > last {
            return true;
        }
        // Heads of the range lists, smallest first position on top.
        let mut heap: std::collections::BinaryHeap<std::cmp::Reverse<(u32, u32, usize, usize)>> =
            std::collections::BinaryHeap::new();
        for (index, set) in sets.iter().enumerate() {
            if let Some(range) = set.ranges.as_slice().first() {
                heap.push(std::cmp::Reverse((range.first, range.last, index, 0)));
            }
        }
        let mut frontier = first;
        while let Some(std::cmp::Reverse((range_first, range_last, index, at))) = heap.pop() {
            #[cfg(test)]
            UNION_COVER_VISITS.with(|count| count.set(count.get() + 1));
            if range_first > frontier {
                return false;
            }
            frontier = frontier.max(range_last.saturating_add(1));
            if frontier > last {
                return true;
            }
            let ranges = sets[index].ranges.as_slice();
            if at + 1 < ranges.len() {
                let next = &ranges[at + 1];
                heap.push(std::cmp::Reverse((next.first, next.last, index, at + 1)));
            }
        }
        frontier > last
    }

    /// Stored ranges as (first, last) position pairs, in layout order.
    pub fn ranges(&self) -> impl Iterator<Item = (u32, u32)> + '_ {
        self.ranges.positions()
    }

    /// Share a stored range list without visiting its ranges.
    pub fn range_handle(&self) -> Ranges {
        self.ranges.clone()
    }

    /// The stored range with the largest first position at or before
    /// `position`, found by binary search.
    pub fn range_at_or_before(&self, position: u32) -> Option<(u32, u32)> {
        let ranges = self.ranges.as_slice();
        let index = ranges.partition_point(|range| range.first <= position);
        (index > 0).then(|| (ranges[index - 1].first, ranges[index - 1].last))
    }

    /// Members in lexical order.
    #[cfg(test)]
    pub fn iter(&self) -> Vec<String> {
        let mut members: Vec<String> = Vec::new();
        for range in self.ranges.as_slice() {
            for position in range.first..=range.last {
                members.push(self.space.id_at(position));
            }
        }
        members.extend(self.extra.iter().cloned());
        members.sort_unstable();
        members
    }

    pub fn range_count(&self) -> usize {
        self.ranges.as_slice().len()
    }

    /// Number of member records, positioned and appended.
    pub fn member_count(&self) -> usize {
        self.ranges
            .as_slice()
            .iter()
            .map(|range| (range.last - range.first + 1) as usize)
            .sum::<usize>()
            + self.extra.len()
    }

    /// Whether any positioned member lies in `[first, last]`.
    pub fn intersects_positions(&self, first: u32, last: u32) -> bool {
        let ranges = self.ranges.as_slice();
        let index = ranges.partition_point(|range| range.last < first);
        ranges.get(index).is_some_and(|range| range.first <= last)
    }

    /// Members in layout order, produced one at a time. Callers that
    /// only test membership or stop at a match pay for what they scan.
    pub fn iter_unordered(&self) -> impl Iterator<Item = String> + '_ {
        self.ranges
            .as_slice()
            .iter()
            .flat_map(|range| range.first..=range.last)
            .map(|position| self.space.id_at(position))
            .chain(self.extra.iter().cloned())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn space_for(ids: &[&str]) -> Rc<Space> {
        // All records share one issuer, so the layout order is the
        // lexical order of the given (sorted) ids.
        let nodes: BTreeMap<String, Node> = ids
            .iter()
            .map(|id| {
                (
                    id.to_string(),
                    Node {
                        id: id.to_string(),
                        issuer: "issuer".into(),
                        previous: Vec::new(),
                        action: serde_json::json!({"kind":"identity.merge"}).into(),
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
        Space::new(&nodes)
    }

    fn set(space: &Rc<Space>, ids: &[&str]) -> IdSet {
        let mut result = IdSet::empty(space.clone());
        for id in ids {
            result.insert(id);
        }
        result
    }

    /// Two fragmented parents with alternating segments: one holds
    /// the even positions, the other the odd ones, 1,000 segments
    /// each. The merge must cover the whole interval, and the charged
    /// bound for it is the total range count times the parent count.
    /// The merge examines each range once.
    #[test]
    fn union_covers_merges_fragmented_parents_in_one_pass() {
        let names: Vec<String> = (0..2_000).map(|i| format!("id{i:04}")).collect();
        let refs: Vec<&str> = names.iter().map(String::as_str).collect();
        let space = space_for(&refs);
        let even: Vec<&str> = refs.iter().step_by(2).copied().collect();
        let odd: Vec<&str> = refs.iter().skip(1).step_by(2).copied().collect();
        let left = set(&space, &even);
        let right = set(&space, &odd);
        assert_eq!(left.range_count(), 1_000);
        assert_eq!(right.range_count(), 1_000);
        let charged_bound = (left.range_count() + right.range_count()) * 2;
        reset_union_cover_visits();
        assert!(IdSet::union_covers(&[&left, &right], 0, 1_999));
        let visits = union_cover_visits();
        assert!(
            visits <= charged_bound,
            "merge visited {visits} ranges, charged bound is {charged_bound}"
        );
        assert!(visits <= left.range_count() + right.range_count());
        // A gap in either parity breaks the cover, in one pass too.
        let holed: Vec<&str> = odd.iter().copied().filter(|id| *id != "id0999").collect();
        let holed = set(&space, &holed);
        reset_union_cover_visits();
        assert!(!IdSet::union_covers(&[&left, &holed], 0, 1_999));
        assert!(union_cover_visits() <= charged_bound);
        // One set alone does not cover, and an empty parent list
        // covers only an empty interval.
        assert!(!IdSet::union_covers(&[&left], 0, 1_999));
        assert!(IdSet::union_covers(&[], 5, 4));
        assert!(!IdSet::union_covers(&[], 0, 1_999));
    }

    #[test]
    fn ranges_merge_and_report_membership() {
        let names: Vec<String> = (0..64).map(|i| format!("id{i:03}")).collect();
        let refs: Vec<&str> = names.iter().map(String::as_str).collect();
        let space = space_for(&refs);
        let cases: Vec<Vec<&str>> = vec![
            vec![],
            vec!["id000"],
            vec!["id000", "id001", "id002", "id010", "id063"],
            refs.clone(),
        ];
        for left in &cases {
            for right in &cases {
                let mut combined = set(&space, left);
                combined.union(&set(&space, right));
                let expected: BTreeSet<&str> = left.iter().chain(right).copied().collect();
                assert_eq!(
                    combined.iter(),
                    expected.iter().map(|s| s.to_string()).collect::<Vec<_>>()
                );
                for name in &names {
                    assert_eq!(combined.contains(name), expected.contains(name.as_str()));
                }
                assert!(!combined.contains("absent"));
            }
        }
    }

    #[test]
    fn ancestry_budget_boundary_is_exact() {
        let budget = AncestryBudget::new();
        assert_eq!(budget.limit(), ANCESTRY_CAP_BASE);
        assert!(budget.charge(ANCESTRY_CAP_BASE - 1));
        assert!(!budget.failed());
        assert!(budget.charge(1));
        assert_eq!(budget.bytes(), ANCESTRY_CAP_BASE);
        assert!(!budget.failed());
        assert!(!budget.charge(1));
        assert!(budget.failed());
        // A set that the cap cannot keep keeps no ranges.
        let names: Vec<String> = (0..4).map(|i| format!("id{i}")).collect();
        let refs: Vec<&str> = names.iter().map(String::as_str).collect();
        let space = space_for(&refs);
        let mut kept = set(&space, &["id0", "id2"]);
        assert_eq!(kept.range_count(), 2);
        assert!(!kept.keep(&budget));
        assert_eq!(kept.range_count(), 0);
        assert!(!kept.contains("id0"));
    }

    /// Only a set with more than one range has storage outside the
    /// set itself, so only such a set consumes the cap.
    #[test]
    fn only_sets_with_several_ranges_consume_the_cap() {
        assert_eq!(stored_bytes(0), 0);
        assert_eq!(stored_bytes(1), 0);
        assert_eq!(stored_bytes(2), 32);
        assert_eq!(stored_bytes(65), 536);
        let names: Vec<String> = (0..8).map(|i| format!("id{i}")).collect();
        let refs: Vec<&str> = names.iter().map(String::as_str).collect();
        let space = space_for(&refs);
        let budget = AncestryBudget::for_records(0);
        let mut chain = set(&space, &refs);
        assert_eq!(chain.range_count(), 1);
        assert!(chain.keep(&budget));
        assert_eq!(budget.bytes(), 0);
        let mut split = set(&space, &["id0", "id2", "id4"]);
        assert!(split.keep(&budget));
        assert_eq!(budget.bytes(), 40);
        assert_eq!(split.range_count(), 3);
    }

    #[test]
    fn the_cap_grows_with_the_record_count() {
        assert_eq!(ancestry_cap(0), ANCESTRY_CAP_BASE);
        assert_eq!(
            ancestry_cap(600_000),
            ANCESTRY_CAP_BASE + 600_000 * ANCESTRY_CAP_PER_RECORD
        );
        assert_eq!(ancestry_cap(usize::MAX), usize::MAX);
        // The value comes from 64-bit arithmetic: a 64-bit build gives
        // the exact value at 4,128,768 records, where a 32-bit build
        // stops at `usize::MAX`.
        let at_4g = ANCESTRY_CAP_BASE as u64 + 4_128_768 * ANCESTRY_CAP_PER_RECORD as u64;
        assert_eq!(at_4g, 1u64 << 32);
        assert_eq!(ancestry_cap(4_128_768) as u64, at_4g.min(usize::MAX as u64));
        let budget = AncestryBudget::for_records(10);
        assert_eq!(budget.limit(), ancestry_cap(10));
        assert!(budget.charge(ancestry_cap(10)));
        assert!(!budget.charge(1));
        assert!(budget.failed());
        // A raised cap does not clear a failure.
        budget.allow_records(11);
        assert_eq!(budget.limit(), ancestry_cap(11));
        assert!(budget.failed());
        // Each appended record adds its allowance, and the cap never falls.
        let budget = AncestryBudget::for_records(10);
        assert!(budget.charge(ancestry_cap(10)));
        budget.allow_records(11);
        assert!(budget.charge(ANCESTRY_CAP_PER_RECORD));
        assert!(!budget.failed());
        budget.allow_records(5);
        assert_eq!(budget.limit(), ancestry_cap(11));
        // A restored total is checked against the cap for the records.
        let budget = AncestryBudget::for_records(10);
        budget.restore_bytes(ancestry_cap(10));
        assert!(!budget.failed());
        budget.restore_bytes(ancestry_cap(10) + 8);
        assert!(budget.failed());
    }

    #[test]
    fn a_chain_closure_is_one_range() {
        let names: Vec<String> = (0..100).map(|i| format!("id{i:03}")).collect();
        let refs: Vec<&str> = names.iter().map(String::as_str).collect();
        let space = space_for(&refs);
        let all = set(&space, &refs);
        assert_eq!(all.range_count(), 1);
        assert_eq!(all.iter().len(), 100);
    }
}
