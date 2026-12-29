//! Reachability for the resolved graph, independent of numerical ranking.
use crate::{refused, Graph, Limits, Parameters, Verdict};
use num_traits::Zero;
use std::collections::BTreeSet;

#[cfg(test)]
thread_local! {
    static PLAIN_PASSES: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

/// Plain reachability is shared by all proofs for this graph.
#[derive(Debug)]
pub struct Influence {
    roots: Vec<usize>,
    reachable: Vec<bool>,
    rows: Vec<Vec<usize>>,
    refusals: Vec<Vec<usize>>,
    continue_routes: bool,
}

impl Influence {
    pub fn from_exact(graph: Graph, parameters: &Parameters) -> Self {
        Self::new(
            graph.q.iter().map(|q| !q.is_zero()),
            graph
                .rows
                .into_iter()
                .map(|row| row.into_iter().map(|edge| edge.to).collect())
                .collect(),
            graph.refusals,
            !parameters.h.is_zero(),
            !parameters.alpha.is_zero(),
        )
    }

    pub(crate) fn new(
        positive_roots: impl Iterator<Item = bool>,
        rows: Vec<Vec<usize>>,
        refusals: Vec<Vec<usize>>,
        first_step: bool,
        continue_routes: bool,
    ) -> Self {
        let mut roots = Vec::new();
        let mut reachable = vec![false; rows.len()];
        for (actor, positive) in positive_roots.enumerate() {
            if positive {
                reachable[actor] = true;
                roots.push(actor);
            }
        }
        let mut stack = if first_step {
            roots.clone()
        } else {
            Vec::new()
        };
        #[cfg(test)]
        PLAIN_PASSES.with(|passes| passes.set(passes.get() + 1));
        while let Some(from) = stack.pop() {
            for &to in &rows[from] {
                if !reachable[to] {
                    reachable[to] = true;
                    if continue_routes {
                        stack.push(to);
                    }
                }
            }
        }
        Self {
            roots,
            reachable,
            rows,
            refusals,
            continue_routes,
        }
    }

    /// Bound each presentation proof by the same graph size in every profile.
    pub fn no_influential_reviewers(&self, verdicts: &[Verdict], limits: &Limits) -> bool {
        // The float word budget reserves at least one proof term per actor.
        let terms = self.rows.len();
        let mut limits = limits.clone();
        limits.max_candidate_actor_terms = limits.max_candidate_actor_terms.min(terms);
        limits.max_refusal_tests = limits.max_refusal_tests.min(terms as u64);
        limits.max_prefixes = limits.max_prefixes.min(terms);
        limits.max_visited_actor_entries = limits.max_visited_actor_entries.min(terms);
        self.excludes(|actor| verdicts[actor] != Verdict::Absent, &limits)
    }

    /// Prove that no permitted route reaches a matching actor.
    /// False also covers an exhausted proof.
    pub fn excludes(&self, judged: impl Fn(usize) -> bool, limits: &Limits) -> bool {
        if self.roots.iter().copied().any(&judged) {
            return false;
        }
        if !self
            .reachable
            .iter()
            .enumerate()
            .any(|(actor, &reached)| reached && judged(actor))
        {
            return true;
        }
        if self.refusals.iter().all(Vec::is_empty) {
            return false;
        }
        // Merge equivalent simple-route states, as the propagation kernel does.
        let mut pending: BTreeSet<_> = self
            .roots
            .iter()
            .map(|&actor| (vec![actor], actor))
            .collect();
        let mut seen = pending.clone();
        let mut entries = pending.len();
        let mut attempts = 0usize;
        let mut tests = 0;
        if seen.len() > limits.max_prefixes || entries > limits.max_visited_actor_entries {
            return false;
        }
        while let Some((path, from)) = pending.pop_first() {
            for &to in &self.rows[from] {
                let Some(next_attempts) = attempts.checked_add(1) else {
                    return false;
                };
                attempts = next_attempts;
                if attempts > limits.max_candidate_actor_terms {
                    return false;
                }
                if path.binary_search(&to).is_ok() {
                    continue;
                }
                match refused(
                    &path,
                    &self.refusals[to],
                    &mut tests,
                    limits.max_refusal_tests,
                ) {
                    Ok(true) => continue,
                    Err(_) => return false,
                    Ok(false) => (),
                }
                if judged(to) {
                    return false;
                }
                if self.continue_routes && !self.rows[to].is_empty() {
                    let mut next = path.clone();
                    let at = next.binary_search(&to).unwrap_err();
                    next.insert(at, to);
                    let state = (next, to);
                    if seen.contains(&state) {
                        continue;
                    }
                    let Some(next_entries) = entries.checked_add(state.0.len()) else {
                        return false;
                    };
                    if seen.len() >= limits.max_prefixes
                        || next_entries > limits.max_visited_actor_entries
                    {
                        return false;
                    }
                    entries = next_entries;
                    seen.insert(state.clone());
                    pending.insert(state);
                }
            }
        }
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::approximate::{self as float, decisions};
    use crate::{rational, Candidate, Eligibility, StartingKind};

    #[test]
    fn one_plain_pass_for_two_candidates_in_each_profile() {
        use Verdict::{Absent, Bless, Curse};

        let candidates = [Bless, Curse].map(|sign| Candidate {
            id: format!("{sign:?}"),
            verdicts: vec![Absent, sign],
            eligibility: Eligibility::Eligible,
            deprecated: false,
        });
        let actors = vec!["a".into(), "b".into()];
        let limits = Limits::default();
        let passes = || PLAIN_PASSES.with(std::cell::Cell::get);
        for profile in [crate::Profile::BoundsV1, crate::Profile::ShunV1] {
            let before = passes();
            let graph = Graph::with_refusals(
                profile,
                actors.clone(),
                vec![rational(1, 1), rational(0, 1)],
                vec![vec![]; 2],
                vec![vec![]; 2],
                &limits,
            )
            .unwrap();
            let proof = Influence::from_exact(graph, &Parameters::default());
            for candidate in &candidates {
                assert!(proof.no_influential_reviewers(&candidate.verdicts, &limits));
            }
            assert_eq!(passes() - before, 1);
            println!("{}: one plain pass for two candidates", profile.name());
        }

        let before = passes();
        let graph = float::Graph::new(
            actors,
            vec![1.0, 0.0],
            vec![vec![]; 2],
            vec![vec![]; 2],
            &limits,
        )
        .unwrap();
        let parameters = float::Parameters {
            h: 3.0,
            alpha: 0.5,
            work: 1,
        };
        let ranking = float::rank(&graph, &parameters, limits.clone()).unwrap();
        let context =
            decisions::DecisionContext::new(&graph, &parameters, &ranking, &limits).unwrap();
        let mut presentation = Vec::new();
        for (candidate, kind) in candidates
            .iter()
            .zip([StartingKind::NativeReviewed, StartingKind::Imported])
        {
            let score = decisions::score(&context, candidate, &limits).unwrap();
            assert!(score.structural_known_zero());
            presentation.push(decisions::Presentation::from_score(
                candidate.id.clone(),
                Some(&score),
                kind,
            ));
        }
        let mut layers = decisions::Layers {
            layers: vec![vec!["Bless".into(), "Curse".into()]],
            comparison_cycle: false,
            incomplete: false,
            unavailable: vec![],
        };
        decisions::order_unjudged(&mut layers, &presentation).unwrap();
        assert_eq!(layers.layers, vec![vec!["Curse", "Bless"]]);
        assert_eq!(passes() - before, 1);
        println!("{}: one plain pass for two candidates", float::ALGORITHM);
    }
}
