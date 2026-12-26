//! Keeps the server's mail connections pointed at the public internet. Users
//! choose which hosts it connects to, so without this one could reach the
//! server's own network, including the cloud provider's metadata service.

use blesus_core::net::is_public;

/// Fails unless every address `host` resolves to is public.
pub async fn require_public(host: &str, allow_private: bool) -> Result<(), String> {
    if allow_private {
        return Ok(());
    }
    let name = host.trim_start_matches('[').trim_end_matches(']');
    let addresses = tokio::net::lookup_host((name, 0))
        .await
        .map_err(|e| format!("config: can't find {host}: {e}"))?;
    let mut found = false;
    for address in addresses {
        found = true;
        if !is_public(address.ip()) {
            return Err(format!("config: {host} is not a public address"));
        }
    }
    if found {
        Ok(())
    } else {
        Err(format!("config: can't find {host}"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_public_addresses_pass() {
        for ip in ["8.8.8.8", "142.250.1.109", "2001:4860:4860::8888"] {
            assert!(is_public(ip.parse().unwrap()), "{ip}");
        }
        for ip in [
            "127.0.0.1", "10.0.0.5", "172.17.0.1", "192.168.1.1", "169.254.169.254", "100.100.1.1",
            "0.0.0.0", "::1", "fd00::1", "fe80::1", "::ffff:169.254.169.254",
        ] {
            assert!(!is_public(ip.parse().unwrap()), "{ip}");
        }
    }
}
