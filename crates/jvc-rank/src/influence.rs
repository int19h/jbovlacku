//! Reachability for presentation order.
use crate::{Graph, Parameters, Verdict};
use num_traits::Zero;
use std::cell::OnceCell;

#[cfg(test)]
thread_local! {
    static PASSES: std::cell::Cell<(usize, usize)> = const { std::cell::Cell::new((0, 0)) };
}

#[derive(Debug)]
pub struct Influence {
    roots: Vec<usize>,
    rows: Vec<Vec<usize>>,
    refusals: Vec<(Vec<usize>, OnceCell<bool>)>,
    plain: OnceCell<Vec<bool>>,
}

impl Influence {
    pub fn from_exact(graph: Graph, p: &Parameters) -> Self {
        let rows = graph
            .rows
            .into_iter()
            .map(|row| row.into_iter().map(|edge| edge.to));
        Self::new(
            graph.q.iter().map(|q| !q.is_zero()),
            rows,
            graph.refusals,
            !p.h.is_zero(),
            !p.alpha.is_zero(),
        )
    }

    pub(crate) fn new(
        roots: impl Iterator<Item = bool>,
        rows: impl Iterator<Item = impl Iterator<Item = usize>>,
        refusals: Vec<Vec<usize>>,
        first_step: bool,
        continue_routes: bool,
    ) -> Self {
        let roots: Vec<_> = roots.collect();
        // With alpha zero, every allowed edge starts at a retained root.
        let rows = rows
            .enumerate()
            .map(|(i, row)| {
                if first_step && (continue_routes || roots[i]) {
                    row.collect()
                } else {
                    Vec::new()
                }
            })
            .collect();
        Self {
            roots: roots
                .iter()
                .enumerate()
                .filter_map(|(i, &root)| root.then_some(i))
                .collect(),
            rows,
            refusals: refusals
                .into_iter()
                .map(|row| (row, OnceCell::new()))
                .collect(),
            plain: OnceCell::new(),
        }
    }

    pub fn no_influential_reviewers(&self, verdicts: &[Verdict]) -> bool {
        verdicts
            .iter()
            .enumerate()
            .all(|(actor, &verdict)| verdict == Verdict::Absent || !self.reaches(actor))
    }

    fn reaches(&self, actor: usize) -> bool {
        self.plain.get_or_init(|| self.reachable(&[]))[actor]
            && self.refusals.get(actor).is_none_or(|(shunners, result)| {
                shunners.is_empty() || *result.get_or_init(|| self.reachable(shunners)[actor])
            })
    }

    fn reachable(&self, omit: &[usize]) -> Vec<bool> {
        #[cfg(test)]
        PASSES.with(|p| {
            let (plain, filtered) = p.get();
            p.set((
                plain + usize::from(omit.is_empty()),
                filtered + usize::from(!omit.is_empty()),
            ));
        });
        let mut seen = vec![false; self.rows.len()];
        for &actor in omit {
            seen[actor] = true;
        }
        let mut enter = |actor| !std::mem::replace(&mut seen[actor], true);
        let mut stack: Vec<_> = self.roots.iter().copied().filter(|&i| enter(i)).collect();
        while let Some(from) = stack.pop() {
            stack.extend(self.rows[from].iter().copied().filter(|&i| enter(i)));
        }
        for &actor in omit {
            seen[actor] = false;
        }
        seen
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::approximate::{self as float, decisions};
    use crate::{rational, Candidate, Edge, Eligibility, Limits, Profile, StartingKind};
    use Verdict::{Absent, Bless, Curse};

    #[test]
    fn one_plain_pass_and_at_most_one_pass_per_shunned_reviewer() {
        let actors = vec!["a".into(), "b".into(), "c".into()];
        let edges = [vec![1], vec![2], vec![]];
        let refusals = vec![vec![], vec![], vec![0]];
        let limits = Limits::default();

        for profile in [Profile::BoundsV1, Profile::ShunV1] {
            PASSES.with(|p| p.set((0, 0)));
            let graph = Graph::with_refusals(
                profile,
                actors.clone(),
                vec![rational(1, 1), rational(0, 1), rational(0, 1)],
                edges
                    .iter()
                    .map(|row| {
                        row.iter()
                            .map(|&to| Edge {
                                to,
                                share: rational(1, 1),
                            })
                            .collect()
                    })
                    .collect(),
                refusals.clone(),
                &limits,
            )
            .unwrap();
            let influence = Influence::from_exact(graph, &Parameters::default());
            let shun = profile == Profile::ShunV1;
            for sign in [Bless, Curse] {
                assert!(!influence.no_influential_reviewers(&[Absent, sign, Absent]));
                assert_eq!(
                    influence.no_influential_reviewers(&[Absent, Absent, sign]),
                    shun
                );
            }
            let passes = PASSES.with(std::cell::Cell::get);
            assert_eq!(passes, (1, usize::from(shun)));
            println!(
                "{} plain={} filtered={}",
                profile.name(),
                passes.0,
                passes.1
            );
        }

        PASSES.with(|p| p.set((0, 0)));
        let graph = float::Graph::new(
            actors,
            vec![1.0, 0.0, 0.0],
            edges
                .iter()
                .map(|row| {
                    row.iter()
                        .map(|&to| float::Edge { to, share: 1.0 })
                        .collect()
                })
                .collect(),
            refusals,
            &limits,
        )
        .unwrap();
        let p = float::Parameters {
            h: 3.0,
            alpha: 0.5,
            work: 100,
        };
        let ranking = float::rank(&graph, &p, limits.clone()).unwrap();
        let context = decisions::DecisionContext::new(&graph, &p, &ranking, &limits).unwrap();
        for sign in [Bless, Curse] {
            for (actor, shunned) in [(1, false), (2, true)] {
                let mut verdicts = vec![Absent; 3];
                verdicts[actor] = sign;
                let candidate = Candidate {
                    id: actor.to_string(),
                    eligibility: Eligibility::Eligible,
                    deprecated: false,
                    verdicts,
                };
                let score = decisions::score(&context, &candidate, &limits).unwrap();
                assert_eq!(
                    score
                        .presentation_kind(StartingKind::NativeReviewed)
                        .is_some(),
                    shunned
                );
            }
        }
        let passes = PASSES.with(std::cell::Cell::get);
        assert_eq!(passes, (1, 1));
        println!(
            "{} plain={} filtered={}",
            float::ALGORITHM,
            passes.0,
            passes.1
        );
    }

    #[test]
    fn root_and_direct_contact_rules() {
        for (h, alpha, expected) in [
            (false, true, vec![true, false, false]),
            (true, false, vec![true, true, false]),
            (true, true, vec![true, true, true]),
        ] {
            let influence = Influence::new(
                [true, false, false].into_iter(),
                [vec![1], vec![2], vec![]].into_iter().map(Vec::into_iter),
                vec![],
                h,
                alpha,
            );
            assert_eq!(
                (0..3).map(|id| influence.reaches(id)).collect::<Vec<_>>(),
                expected
            );
        }
    }
}
