//! UUIDv7 (RFC 9562, section 5.7): a session's id. 48 bits of Unix time in
//! milliseconds, the version (7), 12 random bits, the variant (0b10), then
//! 62 random bits. Unique on every machine without coordination, and in
//! order of creation when sorted as text, so a session's id says when it was
//! made.

// Reading an id's time is for the tests, not the app yet.
#![cfg_attr(not(test), allow(dead_code))]

use std::io::Read;

/// A new id for `ms` (Unix time in milliseconds), its random bits from the
/// system's random source (`/dev/urandom`), else from the time, the process
/// and a counter: unique within this process even then.
pub fn new(ms: u64) -> String {
    let mut random = [0u8; 10];
    let read = std::fs::File::open("/dev/urandom")
        .and_then(|mut f| f.read_exact(&mut random))
        .is_ok();
    if !read {
        random = fallback_random(ms);
    }
    at(ms, random)
}

fn fallback_random(ms: u64) -> [u8; 10] {
    use std::sync::atomic::{AtomicU64, Ordering};
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let n = COUNTER.fetch_add(1, Ordering::Relaxed);
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.subsec_nanos())
        .unwrap_or(0) as u64;
    let mixed = (nanos ^ (u64::from(std::process::id()) << 32) ^ ms.rotate_left(17))
        .wrapping_mul(0x9E37_79B9_7F4A_7C15)
        ^ n;
    let mut out = [0u8; 10];
    out[..8].copy_from_slice(&mixed.to_be_bytes());
    out[8..].copy_from_slice(&(n as u16).to_be_bytes());
    out
}

/// The id for `ms` with these random bits (74 of the 80 are used).
pub fn at(ms: u64, random: [u8; 10]) -> String {
    let ms = ms & 0xFFFF_FFFF_FFFF;
    let mut b = [0u8; 16];
    b[..6].copy_from_slice(&ms.to_be_bytes()[2..]);
    b[6..].copy_from_slice(&random);
    b[6] = 0x70 | (b[6] & 0x0F);
    b[8] = 0x80 | (b[8] & 0x3F);
    let hex: String = b.iter().map(|x| format!("{x:02x}")).collect();
    format!(
        "{}-{}-{}-{}-{}",
        &hex[..8],
        &hex[8..12],
        &hex[12..16],
        &hex[16..20],
        &hex[20..]
    )
}

/// When the session with id `id` was made (Unix ms), if it's a UUIDv7.
pub fn time_of(id: &str) -> Option<u64> {
    if !is_v7(id) {
        return None;
    }
    let hex: String = id.chars().filter(|c| *c != '-').take(12).collect();
    u64::from_str_radix(&hex, 16).ok()
}

/// Whether `id` is a UUIDv7 as `at` writes them (lower-case hex).
pub fn is_v7(id: &str) -> bool {
    let b = id.as_bytes();
    id.len() == 36
        && [8, 13, 18, 23].iter().all(|&i| b[i] == b'-')
        && id
            .chars()
            .enumerate()
            .all(|(i, c)| [8, 13, 18, 23].contains(&i) || matches!(c, '0'..='9' | 'a'..='f'))
        && b[14] == b'7'
        && matches!(b[19], b'8' | b'9' | b'a' | b'b')
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_layout_is_rfc_9562s() {
        // RFC 9562, appendix A.6: 2022-02-22 19:22:22.000 UTC.
        let id = at(
            0x017F_22E2_79B0,
            [0xCC, 0xC3, 0x18, 0xC4, 0xDC, 0x0C, 0x0C, 0x07, 0x39, 0x8F],
        );
        assert_eq!(id, "017f22e2-79b0-7cc3-98c4-dc0c0c07398f");
        assert!(is_v7(&id));
        assert_eq!(time_of(&id), Some(0x017F_22E2_79B0));
    }

    #[test]
    fn the_version_and_variant_bits_are_set_whatever_the_random_bits() {
        for fill in [0x00u8, 0xFF, 0x5A] {
            let id = at(1, [fill; 10]);
            assert!(is_v7(&id), "{id}");
            assert_eq!(&id[14..15], "7");
        }
    }

    #[test]
    fn ids_sort_by_time_and_are_unique() {
        let a = new(1_700_000_000_000);
        let b = new(1_700_000_000_001);
        let c = new(1_700_000_000_001);
        assert!(a < b && a < c, "{a} {b} {c}");
        assert_ne!(b, c);
        let many: std::collections::HashSet<String> = (0..2000).map(|_| new(5)).collect();
        assert_eq!(many.len(), 2000);
    }

    #[test]
    fn the_fallback_is_unique_within_the_process() {
        let a = at(9, fallback_random(9));
        let b = at(9, fallback_random(9));
        assert_ne!(a, b);
        assert!(is_v7(&a));
    }

    #[test]
    fn only_v7_ids_have_a_time() {
        assert_eq!(
            time_of("97254266-ea92-4653-a2cd-3378106a4dd5"),
            None,
            "v4: an agent's id"
        );
        assert_eq!(time_of("not an id"), None);
        assert_eq!(
            time_of("017F22E2-79B0-7CC3-98C4-DC0C0C07398F"),
            None,
            "upper case isn't written"
        );
        assert!(
            !is_v7("017f22e2-79b0-7cc3-c8c4-dc0c0c07398f"),
            "variant 0b11"
        );
    }
}
