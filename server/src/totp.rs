//! Two-step sign-in codes (RFC 6238): six digits that change every 30 seconds.

use std::time::{SystemTime, UNIX_EPOCH};

use hmac::{Hmac, Mac};
use sha1::Sha1;

const STEP_SECONDS: u64 = 30;

fn code_at(secret: &[u8], step: u64) -> u32 {
    let mut mac = Hmac::<Sha1>::new_from_slice(secret).expect("any key length works");
    mac.update(&step.to_be_bytes());
    let digest = mac.finalize().into_bytes();
    let offset = (digest[19] & 0x0f) as usize;
    let word = u32::from_be_bytes(digest[offset..offset + 4].try_into().expect("four bytes"));
    (word & 0x7fff_ffff) % 1_000_000
}

/// The time step a code belongs to, allowing for a slightly wrong clock. Steps
/// up to `used` are spent, so a code works only once.
pub fn verify_at(secret: &[u8], code: &str, seconds: u64, used: u64) -> Option<u64> {
    let code: u32 = code.trim().replace(' ', "").parse().ok()?;
    let now = seconds / STEP_SECONDS;
    (now.saturating_sub(1)..=now + 1).find(|&step| step > used && code_at(secret, step) == code)
}

pub fn verify(secret: &[u8], code: &str, used: u64) -> Option<u64> {
    let seconds = SystemTime::now().duration_since(UNIX_EPOCH).ok()?.as_secs();
    verify_at(secret, code, seconds, used)
}

/// The spelling authenticator apps expect.
pub fn base32(bytes: &[u8]) -> String {
    const ALPHABET: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
    let (mut bits, mut count, mut out) = (0u32, 0, String::new());
    for &byte in bytes {
        bits = (bits << 8) | u32::from(byte);
        count += 8;
        while count >= 5 {
            count -= 5;
            out.push(ALPHABET[((bits >> count) & 31) as usize] as char);
        }
    }
    if count > 0 {
        out.push(ALPHABET[((bits << (5 - count)) & 31) as usize] as char);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn matches_the_standard_examples_and_works_once() {
        let secret = b"12345678901234567890";
        // RFC 6238 appendix B, last six digits.
        assert_eq!(verify_at(secret, "287082", 59, 0), Some(1));
        assert_eq!(verify_at(secret, "081804", 1111111109, 0), Some(37037036));
        assert_eq!(verify_at(secret, "287082", 59, 1), None);
        assert_eq!(verify_at(secret, "287082", 200, 0), None);
        assert_eq!(base32(b"foobar"), "MZXW6YTBOI");
    }
}
