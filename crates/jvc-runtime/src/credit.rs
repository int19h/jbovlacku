use jvc_rank::Ranking;

const MAX_GRAPHS: usize = 16;
const MAX_BYTES: usize = 8 << 20;

struct Entry {
    key: Box<str>,
    ranking: Option<Ranking>,
    bytes: usize,
}

// The session or ranking base fixes the view and kernel limits. A personal
// ranker also checks the overlay before each call.
#[derive(Default)]
pub(super) struct Credit {
    entries: Vec<Entry>,
    overlay: Option<String>,
}

impl Credit {
    pub(super) fn bind(&mut self, overlay: Option<&[u8]>) {
        let binding = overlay.map(|bytes| jvc_core::hash_id("sha256:", b"", bytes));
        if self.overlay != binding {
            self.entries.clear();
            self.overlay = binding;
        }
    }

    // A hit can hold a graph failure. Keep the most recent entry last.
    pub(super) fn get(&mut self, key: &str) -> Option<Option<Ranking>> {
        let index = self.entries.iter().position(|e| &*e.key == key)?;
        self.entries[index..].rotate_left(1);
        Some(self.entries.last().unwrap().ranking.clone())
    }

    pub(super) fn insert(&mut self, key: &str, ranking: Option<&Ranking>) {
        // Reserve space for all entry slots and the cache itself. Cloning
        // copies only the live digits. Round each integer up to a 64-bit
        // limb and allow extra space for allocation and alignment.
        let mut bytes = key.len() + 64;
        if let Some(ranking) = ranking {
            for weight in &ranking.weights {
                bytes += size_of_val(weight);
                for value in [&weight.lower, &weight.upper] {
                    for integer in [value.numer(), value.denom()] {
                        bytes += 32 + integer.bits().div_ceil(64) as usize * 8;
                    }
                }
                if bytes > MAX_BYTES {
                    return;
                }
            }
        }
        let budget = MAX_BYTES - MAX_GRAPHS * size_of::<Entry>() - 256;
        if bytes > budget {
            return;
        }
        let mut total = bytes + self.entries.iter().map(|e| e.bytes).sum::<usize>();
        while self.entries.len() == MAX_GRAPHS || total > budget {
            total -= self.entries.remove(0).bytes;
        }
        self.entries.push(Entry {
            key: key.into(),
            ranking: ranking.cloned(),
            bytes,
        });
    }
}

impl Credit {
    pub(super) fn rank(
        &mut self,
        evaluation: &jvc_state::Evaluation,
        word: &str,
        reviewers: Option<usize>,
        groups: &[jvc_state::ConversionGroup],
    ) -> jvc_core::Result<serde_json::Value> {
        super::rank_word_with_limits(
            evaluation,
            word,
            reviewers,
            groups,
            &jvc_rank::Limits::default(),
            super::MAX_FAILED_GRAPH_BYTES,
            Some(self),
        )
    }
}
