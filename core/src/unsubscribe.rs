//! RFC 8058 one-click unsubscribe.

use crate::error::{Error, Result};

/// POSTs `List-Unsubscribe=One-Click` to the provided https URL. Returns Ok on
/// any 2xx.
pub async fn one_click(url: &str) -> Result<()> {
    // RFC 8058 allows only https, and the endpoint must not redirect.
    if !url.to_ascii_lowercase().starts_with("https://") {
        return Err(Error::Config("one-click unsubscribe needs an https link".into()));
    }
    let client = crate::net::http_client()
        .redirect(reqwest::redirect::Policy::none())
        .build()?;
    let response = client
        .post(url)
        .header("Content-Type", "application/x-www-form-urlencoded")
        .body("List-Unsubscribe=One-Click")
        .send()
        .await?;
    if !response.status().is_success() {
        let status = response.status();
        let said = crate::net::read_capped(response, 4096).await.unwrap_or_default();
        let text = String::from_utf8_lossy(&said);
        return Err(Error::Config(format!("unsubscribe one-click: {status}: {text}")));
    }
    Ok(())
}
