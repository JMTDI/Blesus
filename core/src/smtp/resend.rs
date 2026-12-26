use base64::{engine::general_purpose, Engine};
use serde::{Deserialize, Serialize};
use serde_json::json;

use super::types::{OutgoingMessage, SaveToSent, SendResult};
use crate::error::{Error, Result};
use crate::secrets;

const BASE: &str = "https://api.resend.com";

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
    let client = reqwest::Client::new();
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

    let response = client
        .post(format!("{BASE}/emails"))
        .bearer_auth(api_key)
        .json(&body)
        .send()
        .await?;

    if !response.status().is_success() {
        let status = response.status();
        let text = response.text().await.unwrap_or_default();
        return Err(Error::Resend(format!("{status}: {text}")));
    }

    let parsed: ResendSendResponse = response.json().await?;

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
        message_id: Some(parsed.id),
        imap_appended,
    })
}

pub async fn send_template(
    api_key: &str,
    template_id: &str,
    from: &str,
    to: &[String],
    variables: &serde_json::Value,
) -> Result<SendResult> {
    let api_key = &secrets::reveal(api_key, secrets::Use::resend()).await?;
    let client = reqwest::Client::new();
    let body = json!({
        "from": from,
        "to": to,
        "template_id": template_id,
        "variables": variables,
    });

    let response = client
        .post(format!("{BASE}/emails"))
        .bearer_auth(api_key)
        .json(&body)
        .send()
        .await?;

    if !response.status().is_success() {
        let status = response.status();
        let text = response.text().await.unwrap_or_default();
        return Err(Error::Resend(format!("{status}: {text}")));
    }

    let parsed: ResendSendResponse = response.json().await?;
    Ok(SendResult {
        message_id: Some(parsed.id),
        imap_appended: None,
    })
}

pub async fn list_templates(api_key: &str) -> Result<Vec<ResendTemplateSummary>> {
    let api_key = &secrets::reveal(api_key, secrets::Use::resend()).await?;
    let client = reqwest::Client::new();
    let response = client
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
