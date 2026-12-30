use std::time::Duration;

use base64::{engine::general_purpose, Engine};
use serde::{Deserialize, Serialize};
use serde_json::json;

use super::types::{OutgoingMessage, SaveToSent, SendResult};
use crate::error::{Error, Result};
use crate::secrets;

const BASE: &str = "https://api.resend.com";

const TIMEOUT: Duration = Duration::from_secs(60);
/// Longer, as large attachments may be going up a slow line.
const SEND_TIMEOUT: Duration = Duration::from_secs(5 * 60);

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ResendSendResponse {
    id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResendTemplateSummary {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub subject: Option<String>,
}

pub async fn send(
    api_key: &str,
    outgoing: &OutgoingMessage,
    save_to_sent: Option<&SaveToSent>,
) -> Result<SendResult> {
    let api_key = &secrets::reveal(api_key, secrets::Use::resend()).await?;
    let mut body = json!({
        "from": outgoing.from,
        "to": outgoing.to,
        "subject": outgoing.subject,
    });
    if !outgoing.cc.is_empty() {
        body["cc"] = json!(outgoing.cc);
    }
    if !outgoing.bcc.is_empty() {
        body["bcc"] = json!(outgoing.bcc);
    }
    let mut inline = Vec::new();
    if let Some(html) = &outgoing.html {
        // Gmail and others drop pictures written into the page itself.
        let (html, pictures) = super::lettre_transport::extract_inline_images(html);
        body["html"] = json!(html);
        for (n, picture) in pictures.iter().enumerate() {
            let extension = picture.content_type.rsplit('/').next().unwrap_or("png").split('+').next();
            inline.push(json!({
                "filename": format!("picture-{}.{}", n + 1, extension.unwrap_or("png")),
                "content": general_purpose::STANDARD.encode(&picture.bytes),
                "content_type": picture.content_type,
                "content_id": picture.cid,
            }));
        }
    }
    if let Some(text) = &outgoing.text {
        body["text"] = json!(text);
    }
    if let Some(reply_to) = &outgoing.reply_to {
        body["reply_to"] = json!(reply_to);
    }
    let mut custom_headers = serde_json::Map::new();
    if let Some(irt) = &outgoing.in_reply_to {
        custom_headers.insert("In-Reply-To".to_string(), json!(irt));
    }
    if let Some(refs) = &outgoing.references {
        custom_headers.insert("References".to_string(), json!(refs));
    }
    if !custom_headers.is_empty() {
        body["headers"] = serde_json::Value::Object(custom_headers);
    }
    if !outgoing.attachments.is_empty() || !inline.is_empty() {
        let mut items = inline;
        for a in &outgoing.attachments {
            let bytes = std::fs::read(&a.path)?;
            let content = general_purpose::STANDARD.encode(&bytes);
            let mut entry = json!({
                "filename": a.filename,
                "content": content,
            });
            if let Some(ct) = &a.content_type {
                entry["content_type"] = json!(ct);
            }
            items.push(entry);
        }
        body["attachments"] = json!(items);
    }

    let response: ResendSendResponse =
        post_email(&format!("{BASE}/emails"), api_key, &body, SEND_TIMEOUT).await?;

    let imap_appended = if let Some(sent) = save_to_sent {
        // Resend's API doesn't return the raw MIME, so re-build it locally via
        // lettre just for the IMAP APPEND. Best effort — don't fail the send.
        match super::lettre_transport::build_sent_copy(outgoing) {
            Ok(message) => {
                let raw = message.formatted();
                match crate::imap::client::append_message(
                    &sent.imap,
                    &sent.folder,
                    &raw,
                    &["\\Seen".to_string()],
                )
                .await
                {
                    Ok(()) => Some(true),
                    Err(e) => {
                        log::warn!("APPEND to Sent folder {} failed: {e}", sent.folder);
                        Some(false)
                    }
                }
            }
            Err(e) => {
                log::warn!("build_message for Sent copy failed: {e}");
                Some(false)
            }
        }
    } else {
        None
    };

    Ok(SendResult {
        message_id: Some(response.id),
        imap_appended,
    })
}

/// A client that gives up after `limit`: one stalled request would otherwise
/// hold up everything waiting to be sent.
fn client(limit: Duration) -> Result<reqwest::Client> {
    Ok(reqwest::Client::builder().connect_timeout(Duration::from_secs(30)).timeout(limit).build()?)
}

async fn post_email(url: &str, api_key: &str, body: &serde_json::Value, limit: Duration) -> Result<ResendSendResponse> {
    // The send queues try again only after "connect:", which is when the
    // request never reached Resend. Anything later may have been taken.
    let failed = |e: reqwest::Error| {
        if e.is_connect() {
            Error::Resend(format!("connect: {e}"))
        } else if e.is_timeout() {
            Error::Resend("no answer in time. The email may have been sent, so check before sending it again".into())
        } else {
            e.into()
        }
    };
    let response = client(limit)?.post(url).bearer_auth(api_key).json(body).send().await.map_err(failed)?;
    if !response.status().is_success() {
        let status = response.status();
        let text = response.text().await.unwrap_or_default();
        return Err(Error::Resend(format!("{status}: {text}")));
    }
    response.json().await.map_err(failed)
}

pub async fn send_template(
    api_key: &str,
    template_id: &str,
    from: &str,
    to: &[String],
    variables: &serde_json::Value,
) -> Result<SendResult> {
    let api_key = &secrets::reveal(api_key, secrets::Use::resend()).await?;
    let body = json!({
        "from": from,
        "to": to,
        "template_id": template_id,
        "variables": variables,
    });
    let response = post_email(&format!("{BASE}/emails"), api_key, &body, TIMEOUT).await?;
    Ok(SendResult {
        message_id: Some(response.id),
        imap_appended: None,
    })
}

pub async fn list_templates(api_key: &str) -> Result<Vec<ResendTemplateSummary>> {
    let api_key = &secrets::reveal(api_key, secrets::Use::resend()).await?;
    let response = client(TIMEOUT)?
        .get(format!("{BASE}/templates"))
        .bearer_auth(api_key)
        .send()
        .await?;

    if !response.status().is_success() {
        let status = response.status();
        let text = response.text().await.unwrap_or_default();
        return Err(Error::Resend(format!("{status}: {text}")));
    }

    #[derive(Deserialize)]
    struct Wrapped {
        data: Vec<ResendTemplateSummary>,
    }

    let parsed: Wrapped = response.json().await?;
    Ok(parsed.data)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn only_a_send_that_never_arrived_reads_as_safe_to_repeat() {
        // Connects, then never says anything.
        let silent = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/emails", silent.local_addr().unwrap());
        let error = post_email(&url, "key", &json!({}), Duration::from_millis(300)).await.unwrap_err().to_string();
        assert!(error.contains("may have been sent") && !error.contains("connect:"), "{error}");

        // Nothing listens there any more.
        drop(silent);
        let error = post_email(&url, "key", &json!({}), Duration::from_secs(5)).await.unwrap_err().to_string();
        assert!(error.starts_with("resend: connect: "), "{error}");
    }
}
