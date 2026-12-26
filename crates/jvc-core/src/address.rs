//! The HTTPS address grammar of `docs/format.md`, section 3. It is an ASCII subset of
//! RFC 3986. No URL library takes part, because a library can change its own rules.

struct Address<'a> {
    host: &'a str,
    port: Option<&'a str>,
    /// The path, query, and fragment, with their first delimiter.
    rest: &'a str,
}

fn split(address: &str) -> Option<Address<'_>> {
    let text = address.strip_prefix("https://")?;
    let (authority, rest) = text.split_at(text.find(['/', '?', '#']).unwrap_or(text.len()));
    let end = if authority.starts_with('[') {
        authority.find(']')? + 1
    } else {
        authority.find(':').unwrap_or(authority.len())
    };
    let (host, port) = authority.split_at(end);
    let port = if port.is_empty() {
        None
    } else {
        Some(port.strip_prefix(':')?)
    };
    (valid_host(host) && port.is_none_or(|port| decimal(port, 1, 65535)) && valid_rest(rest))
        .then_some(Address { host, port, rest })
}

/// A decimal number without leading zeros, inside its range.
fn decimal(text: &str, low: u32, high: u32) -> bool {
    text.len() <= 5
        && text.bytes().all(|b| b.is_ascii_digit())
        && (text.len() == 1 || !text.starts_with('0'))
        && text.parse::<u32>().is_ok_and(|n| (low..=high).contains(&n))
}

fn valid_host(host: &str) -> bool {
    if let Some(inner) = host.strip_prefix('[') {
        return inner.strip_suffix(']').is_some_and(|ip| ipv6(ip).is_some());
    }
    let labels = || host.split('.');
    let last = labels().next_back().unwrap_or_default();
    let hexadecimal = last
        .strip_prefix("0x")
        .or_else(|| last.strip_prefix("0X"))
        .is_some_and(|digits| digits.bytes().all(|b| b.is_ascii_hexdigit()));
    if hexadecimal {
        return false;
    }
    if !last.is_empty() && last.bytes().all(|b| b.is_ascii_digit()) {
        return labels().count() == 4 && labels().all(|octet| decimal(octet, 0, 255));
    }
    labels().all(|label| {
        !label.is_empty()
            && !label.starts_with('-')
            && !label.ends_with('-')
            && label
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-')
    })
}

fn ipv6(text: &str) -> Option<[u16; 8]> {
    let groups = |side: &str| -> Option<Vec<u16>> {
        if side.is_empty() {
            return Some(Vec::new());
        }
        side.split(':')
            .map(|group| {
                ((1..=4).contains(&group.len()) && group.bytes().all(|b| b.is_ascii_hexdigit()))
                    .then(|| u16::from_str_radix(group, 16).ok())
                    .flatten()
            })
            .collect()
    };
    let mut result = [0; 8];
    match text.split_once("::") {
        None => {
            let all = groups(text)?;
            result = all.try_into().ok()?;
        }
        Some((left, right)) => {
            let (left, right) = (groups(left)?, groups(right)?);
            // The mark replaces at least one zero group.
            if left.len() + right.len() > 7 {
                return None;
            }
            result[..left.len()].copy_from_slice(&left);
            result[8 - right.len()..].copy_from_slice(&right);
        }
    }
    Some(result)
}

/// Lowercase, no leading zeros, and `::` for the first longest run of two or more zeros.
fn canonical_ipv6(groups: [u16; 8]) -> String {
    let (mut start, mut length) = (0, 1);
    let mut run = 0;
    for (at, group) in groups.iter().enumerate() {
        run = if *group == 0 { run + 1 } else { 0 };
        if run > length {
            (start, length) = (at + 1 - run, run);
        }
    }
    let join = |side: &[u16]| {
        side.iter()
            .map(|group| format!("{group:x}"))
            .collect::<Vec<_>>()
            .join(":")
    };
    if length < 2 {
        return join(&groups);
    }
    format!(
        "{}::{}",
        join(&groups[..start]),
        join(&groups[start + length..])
    )
}

/// `rest` is empty or starts with the delimiter that ended the authority.
fn valid_rest(rest: &str) -> bool {
    let bytes = rest.as_bytes();
    let mut fragment = false;
    let mut at = 0;
    while let Some(b) = bytes.get(at) {
        match b {
            b'%' => {
                if !bytes
                    .get(at + 1..at + 3)
                    .is_some_and(|hex| hex.iter().all(u8::is_ascii_hexdigit))
                {
                    return false;
                }
                at += 2;
            }
            b'#' if fragment => return false,
            b'#' => fragment = true,
            // The first `?` starts the query. Later ones are plain characters of a tail.
            b'/' | b'?' => {}
            b if b.is_ascii_alphanumeric() || b"-._~!$&'()*+,;=:@".contains(b) => {}
            _ => return false,
        }
        at += 1;
    }
    true
}

/// Whether a signed string is an HTTPS address of format version 1.
pub fn is_https_address(text: &str) -> bool {
    split(text).is_some()
}

/// Whether a signed string is a canonical HTTPS origin of format version 1.
pub fn is_https_origin(text: &str) -> bool {
    split(text).is_some_and(|address| {
        let canonical_host = match address.host.strip_prefix('[') {
            Some(inner) => {
                let ip = &inner[..inner.len() - 1];
                ipv6(ip).is_some_and(|groups| canonical_ipv6(groups) == ip)
            }
            None => !address.host.bytes().any(|b| b.is_ascii_uppercase()),
        };
        canonical_host && address.port != Some("443") && address.rest.is_empty()
    })
}

/// A source name that begins with `https:` in any ASCII case is an address.
pub(crate) fn names_https(text: &str) -> bool {
    text.as_bytes()
        .get(..6)
        .is_some_and(|scheme| scheme.eq_ignore_ascii_case(b"https:"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn canonical_ipv6_uses_the_first_longest_zero_run() {
        for (text, expected) in [
            ("0:0:0:0:0:0:0:0", "::"),
            ("0:0:0:0:0:0:0:1", "::1"),
            ("1:0:0:0:0:0:0:0", "1::"),
            ("f:0:0:1:0:0:1:1", "f::1:0:0:1:1"),
            ("f:0:0:1:0:0:0:1", "f:0:0:1::1"),
            ("1:0:2:3:4:5:6:7", "1:0:2:3:4:5:6:7"),
            ("2001:0DB8::00aB", "2001:db8::ab"),
        ] {
            assert_eq!(canonical_ipv6(ipv6(text).unwrap()), expected);
        }
        for text in [
            "",
            ":",
            ":::",
            "1::2::3",
            "1:2:3:4:5:6:7",
            "12345::",
            "::g",
            "1:",
        ] {
            assert_eq!(ipv6(text), None, "{text}");
        }
        // One zero group can be shortened. Eight written groups leave none to replace.
        assert!(ipv6("1:2:3:4:5:6:7::").is_some());
        assert!(ipv6("1:2:3:4::5:6:7:8").is_none());
    }
}
