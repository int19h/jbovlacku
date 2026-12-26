//! Version 1 text rules. The pinned Unicode 16.0.0 tables decide every result.
//! A later standard library or host can use other tables, so these rules never ask one.
use crate::{Error, Result};
use unicode_normalization::{UnicodeNormalization, char::is_public_assigned};

/// White_Space in Unicode 16.0.0.
pub fn is_white_space(c: char) -> bool {
    matches!(
        c,
        '\u{9}'..='\u{d}'
            | ' '
            | '\u{85}'
            | '\u{a0}'
            | '\u{1680}'
            | '\u{2000}'..='\u{200a}'
            | '\u{2028}'
            | '\u{2029}'
            | '\u{202f}'
            | '\u{205f}'
            | '\u{3000}'
    )
}

/// General category Cc in Unicode 16.0.0.
pub fn is_control(c: char) -> bool {
    matches!(c, '\0'..='\u{1f}' | '\u{7f}'..='\u{9f}')
}

/// Any general category except Cn in Unicode 16.0.0. Private use counts as assigned.
pub fn is_assigned(c: char) -> bool {
    matches!(
        c,
        '\u{e000}'..='\u{f8ff}' | '\u{f0000}'..='\u{ffffd}' | '\u{100000}'..='\u{10fffd}'
    ) || is_public_assigned(c)
}

pub(crate) fn require_assigned(text: &str) -> Result<()> {
    if let Some(c) = text.chars().find(|c| !is_assigned(*c)) {
        return Err(Error::new(
            "spelling",
            format!(
                "U+{:04X} is not an assigned character in Unicode 16.0.0",
                c as u32
            ),
        ));
    }
    Ok(())
}

pub fn trim_white_space(text: &str) -> &str {
    text.trim_matches(is_white_space)
}

/// Trim and compose a name that an author typed. A name is prose, so it can hold any scalar.
pub fn author_text(text: &str) -> String {
    trim_white_space(text).nfc().collect()
}

/// Compose a new spelling from a source. Keep its edge white space for the strict check.
pub fn compose_spelling(text: &str) -> Result<String> {
    require_assigned(text)?;
    Ok(text.nfc().collect())
}

/// Prepare a spelling that an author typed. The strict check still applies to the result.
pub fn author_spelling(text: &str) -> Result<String> {
    compose_spelling(trim_white_space(text))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frozen_sets_have_the_unicode_16_members() {
        let all = || (0..=0x10ffff).filter_map(char::from_u32);
        assert_eq!(unicode_normalization::UNICODE_VERSION, (16, 0, 0));
        // Unicode 16.0.0 publishes 154,998 graphic and format characters.
        assert_eq!(
            all()
                .filter(|c| is_public_assigned(*c) && !is_control(*c))
                .count(),
            154_998
        );
        assert_eq!(all().filter(|c| is_control(*c)).count(), 65);
        assert_eq!(all().filter(|c| is_white_space(*c)).count(), 25);
        assert_eq!(
            all()
                .filter(|c| is_assigned(*c) && !is_public_assigned(*c))
                .count(),
            137_468
        );
        // U+1ADD is new in Unicode 17. A plane end is a noncharacter.
        for c in ['\u{378}', '\u{1add}', '\u{fdd0}', '\u{ffff}', '\u{10ffff}'] {
            assert!(!is_assigned(c), "U+{:04X}", c as u32);
        }
        for c in ['\u{105c9}', '\u{e000}', '\u{10fffd}', '\u{feff}', '\0'] {
            assert!(is_assigned(c), "U+{:04X}", c as u32);
        }
    }

    #[test]
    fn an_unassigned_scalar_never_reaches_composition() {
        assert!(compose_spelling("a\u{1add}\u{307}").is_err());
        assert!(author_spelling(" \u{378} ").is_err());
        assert_eq!(author_text(" a\u{1add}\u{307} "), "a\u{1add}\u{307}");
        assert_eq!(
            author_spelling("\u{3000}\u{85}a\u{301}\u{a0}").unwrap(),
            "á"
        );
        assert_eq!(
            author_spelling("\u{feff}bau\u{feff}").unwrap(),
            "\u{feff}bau\u{feff}"
        );
        assert_eq!(compose_spelling(" a\u{301} ").unwrap(), " á ");
    }
}
