//! On a server, users choose which hosts it connects to, so it connects only to
//! addresses it has checked are public. Checking a name and then looking it up
//! again to connect would let it answer differently the second time.

use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

static PUBLIC_ONLY: AtomicBool = AtomicBool::new(false);

/// For a server. The desktop app may reach the user's own network.
pub fn set_public_only(on: bool) {
    PUBLIC_ONLY.store(on, Ordering::Relaxed);
}

pub fn public_only() -> bool {
    PUBLIC_ONLY.load(Ordering::Relaxed)
}

fn public_v4(ip: Ipv4Addr) -> bool {
    let [a, b, ..] = ip.octets();
    !(ip.is_private()
        || ip.is_loopback()
        || ip.is_link_local()
        || ip.is_unspecified()
        || ip.is_broadcast()
        || ip.is_multicast()
        || a == 0
        // Carrier-grade NAT, which includes Tailscale.
        || (a == 100 && (64..128).contains(&b))
        || a >= 240)
}

fn public_v6(ip: Ipv6Addr) -> bool {
    if let Some(v4) = ip.to_ipv4() {
        return public_v4(v4);
    }
    let [first, second, ..] = ip.segments();
    !(ip.is_loopback()
        || ip.is_unspecified()
        || ip.is_multicast()
        // Unique local and link local.
        || (first & 0xfe00) == 0xfc00
        || (first & 0xffc0) == 0xfe80
        // Ways of writing an IPv4 address that may be private.
        || first == 0x2002
        || (first == 0x64 && second == 0xff9b))
}

pub fn is_public(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => public_v4(v4),
        IpAddr::V6(v6) => public_v6(v6),
    }
}

/// The addresses to connect to for `host`.
pub async fn resolve(host: &str, port: u16) -> std::io::Result<Vec<SocketAddr>> {
    let mut addresses: Vec<SocketAddr> = tokio::net::lookup_host((host, port)).await?.collect();
    if public_only() {
        addresses.retain(|address| is_public(address.ip()));
    }
    if addresses.is_empty() {
        return Err(std::io::Error::other(format!("{host} has no address that can be used")));
    }
    Ok(addresses)
}

struct Checked;

impl reqwest::dns::Resolve for Checked {
    fn resolve(&self, name: reqwest::dns::Name) -> reqwest::dns::Resolving {
        Box::pin(async move {
            let addresses = resolve(name.as_str(), 0).await?;
            Ok(Box::new(addresses.into_iter()) as reqwest::dns::Addrs)
        })
    }
}

/// Reads a body from a server we don't control, up to `most` bytes.
pub async fn read_capped(mut response: reqwest::Response, most: usize) -> crate::Result<Vec<u8>> {
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await? {
        if body.len() + chunk.len() > most {
            return Err(crate::Error::Config("the server sent too much".into()));
        }
        body.extend_from_slice(&chunk);
    }
    Ok(body)
}

/// For requests to a host a user or an email chose.
pub fn http_client() -> reqwest::ClientBuilder {
    let builder = reqwest::Client::builder().timeout(std::time::Duration::from_secs(120));
    if public_only() {
        builder.dns_resolver(Arc::new(Checked))
    } else {
        builder
    }
}
