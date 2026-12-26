use lettre::{
    message::{header::{ContentDisposition, ContentId, ContentType, HeaderName, HeaderValue, InReplyTo, References}, Attachment, Mailbox, Message, MessageBuilder, MultiPart, SinglePart},
    transport::smtp::{
        authentication::Credentials,
        client::{Tls, TlsParameters},
        AsyncSmtpTransport,
    },
    AsyncTransport, Tokio1Executor,
};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use super::types::{
    OutgoingAttachment, OutgoingMessage, SaveToSent, SendResult, SmtpConfig, SmtpSecurity,
};
use crate::error::{Error, Result};
use crate::secrets;

/// Encode a subject string for use as an RFC 2047 MIME header value.
///
/// If the string is ASCII it is returned unchanged (lettre passes it through
/// verbatim).  Otherwise every byte is placed into `=?UTF-8?B?...?=`
/// base64-encoded words of at most 45 raw bytes each.  Crucially, pairs of
/// Unicode regional-indicator characters (U+1F1E6–U+1F1FF, i.e. flag emoji)
/// are *never* split across word boundaries — splitting them causes email
/// clients that decode each word independently to show two isolated letters
/// instead of a country flag.
fn encode_subject_rfc2047(subject: &str) -> String {
    if subject.is_ascii() {
        return subject.to_string();
    }

    // 45 raw bytes → 60 base64 chars → 72-char encoded word (within RFC limit of 75).
    const MAX_BYTES: usize = 45;

    let chars: Vec<char> = subject.chars().collect();
    let mut words: Vec<String> = Vec::new();
    let mut chunk = Vec::<u8>::with_capacity(MAX_BYTES + 8);
    let mut buf = [0u8; 4];
    let mut i = 0;

    while i < chars.len() {
        let c = chars[i];
        let clen = c.encode_utf8(&mut buf).len();

        // Is this the first of a regional-indicator pair?
        let is_flag_start = ('\u{1F1E6}'..='\u{1F1FF}').contains(&c)
            && i + 1 < chars.len()
            && ('\u{1F1E6}'..='\u{1F1FF}').contains(&chars[i + 1]);

        let mut tmp = [0u8; 4];
        let need = if is_flag_start {
            clen + chars[i + 1].encode_utf8(&mut tmp).len()
        } else {
            clen
        };

        // Flush current chunk if adding `need` bytes would overflow it.
        if chunk.len() + need > MAX_BYTES && !chunk.is_empty() {
            words.push(format!("=?utf-8?b?{}?=", b64_encode(&chunk)));
            chunk.clear();
        }

        chunk.extend_from_slice(&buf[..clen]);
        i += 1;

        // For a flag pair, immediately add the second regional indicator to
        // keep both characters in the same encoded word.
        if is_flag_start {
            let c2 = chars[i];
            let clen2 = c2.encode_utf8(&mut buf).len();
            chunk.extend_from_slice(&buf[..clen2]);
            i += 1;
        }
    }

    if !chunk.is_empty() {
        words.push(format!("=?utf-8?b?{}?=", b64_encode(&chunk)));
    }

    words.join(" ")
}

/// Minimal standard Base64 encoder (RFC 4648 §4, with `=` padding).
fn b64_encode(data: &[u8]) -> String {
    const T: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity((data.len() + 2) / 3 * 4);
    for ch in data.chunks(3) {
        let b0 = ch[0] as u32;
        let b1 = if ch.len() > 1 { ch[1] as u32 } else { 0 };
        let b2 = if ch.len() > 2 { ch[2] as u32 } else { 0 };
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(T[((n >> 18) & 63) as usize] as char);
        out.push(T[((n >> 12) & 63) as usize] as char);
        out.push(if ch.len() > 1 { T[((n >> 6) & 63) as usize] as char } else { '=' });
        out.push(if ch.len() > 2 { T[(n & 63) as usize] as char } else { '=' });
    }
    out
}

pub async fn test_connection(config: &SmtpConfig) -> Result<()> {
    let transport = build_transport(config).await?;
    let ok = transport
        .test_connection()
        .await
        .map_err(|e| Error::Smtp(format!("test: {e}")))?;
    if !ok {
        return Err(Error::Smtp("server rejected test connection".into()));
    }
    Ok(())
}

pub async fn send(
    config: &SmtpConfig,
    outgoing: &OutgoingMessage,
    save_to_sent: Option<&SaveToSent>,
) -> Result<SendResult> {
    let transport = build_transport(config).await?;
    let stamp = Stamp::new(&outgoing.from);
    let message = build_with(outgoing, &stamp, false)?;
    // Built before sending, so a problem here can't come after the mail has
    // gone. The Sent copy alone keeps who was blind-copied.
    let copy = match save_to_sent {
        Some(_) => Some(build_with(outgoing, &stamp, true)?.formatted()),
        None => None,
    };

    let response = transport
        .send(message)
        .await
        .map_err(|e| Error::Smtp(format!("send: {e}")))?;

    let message_id = response
        .message()
        .next()
        .map(str::to_string);

    let imap_appended = if let (Some(sent), Some(raw)) = (save_to_sent, copy) {
        // Best effort — never fail the send because the Sent copy couldn't be
        // appended. The mail is already out the door by this point.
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
    } else {
        None
    };

    Ok(SendResult {
        message_id,
        imap_appended,
    })
}

async fn build_transport(config: &SmtpConfig) -> Result<AsyncSmtpTransport<Tokio1Executor>> {
    // A saved password is never sent unencrypted.
    if matches!(config.security, SmtpSecurity::None) && config.password.starts_with(secrets::REFERENCE) {
        return Err(Error::Config("Choose SSL or STARTTLS to use the saved password.".into()));
    }
    let password = secrets::reveal(&config.password, secrets::Use::smtp(&config.host)).await?;
    // On a server, the address that was checked. The certificate is still
    // checked against the name.
    let address = if crate::net::public_only() {
        crate::net::resolve(&config.host, config.port)
            .await
            .map_err(|e| Error::Smtp(format!("connect: {e}")))?[0]
            .ip()
            .to_string()
    } else {
        config.host.clone()
    };
    let tls = || TlsParameters::new(config.host.clone()).map_err(|e| Error::Smtp(format!("tls: {e}")));
    let builder = AsyncSmtpTransport::<Tokio1Executor>::builder_dangerous(address).tls(match config.security {
        SmtpSecurity::Ssl => Tls::Wrapper(tls()?),
        SmtpSecurity::StartTls => Tls::Required(tls()?),
        SmtpSecurity::None => Tls::None,
    });

    let creds = Credentials::new(config.username.clone(), password);

    Ok(builder.port(config.port).credentials(creds).build())
}

/// What the sent message and its saved copy share.
struct Stamp {
    id: String,
    at: SystemTime,
}

impl Stamp {
    fn new(from: &str) -> Self {
        static COUNT: AtomicU64 = AtomicU64::new(0);
        let at = SystemTime::now();
        let nanos = at.duration_since(UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
        let domain = from.parse::<Mailbox>().map(|m| m.email.domain().to_string()).unwrap_or_default();
        let domain = if domain.is_empty() { "blesus.local".to_string() } else { domain };
        let n = COUNT.fetch_add(1, Ordering::Relaxed);
        Self { id: format!("<blesus.{nanos:x}.{n}@{domain}>"), at }
    }
}

/// The copy of a message to keep, for senders that don't go through SMTP.
pub fn build_sent_copy(outgoing: &OutgoingMessage) -> Result<Message> {
    build_with(outgoing, &Stamp::new(&outgoing.from), true)
}

fn build_with(outgoing: &OutgoingMessage, stamp: &Stamp, keep_bcc: bool) -> Result<Message> {
    let from: Mailbox = outgoing
        .from
        .parse()
        .map_err(|e| Error::Smtp(format!("parse from: {e}")))?;

    // The header is written pre-encoded, so strip line breaks to prevent
    // header injection via the subject.
    let subject: String = outgoing.subject.chars().filter(|c| *c != '\r' && *c != '\n').collect();
    let encoded_subject = encode_subject_rfc2047(&subject);
    let subject_hv = HeaderValue::dangerous_new_pre_encoded(
        HeaderName::new_from_ascii_str("Subject"),
        subject,
        encoded_subject,
    );
    let mut builder: MessageBuilder = Message::builder()
        .from(from)
        .raw_header(subject_hv)
        .message_id(Some(stamp.id.clone()))
        .date(stamp.at);
    if keep_bcc {
        builder = builder.keep_bcc();
    }

    for to in &outgoing.to {
        let addr: Mailbox = to
            .parse()
            .map_err(|e| Error::Smtp(format!("parse to: {e}")))?;
        builder = builder.to(addr);
    }
    for cc in &outgoing.cc {
        let addr: Mailbox = cc
            .parse()
            .map_err(|e| Error::Smtp(format!("parse cc: {e}")))?;
        builder = builder.cc(addr);
    }
    for bcc in &outgoing.bcc {
        let addr: Mailbox = bcc
            .parse()
            .map_err(|e| Error::Smtp(format!("parse bcc: {e}")))?;
        builder = builder.bcc(addr);
    }
    if let Some(reply_to) = &outgoing.reply_to {
        let addr: Mailbox = reply_to
            .parse()
            .map_err(|e| Error::Smtp(format!("parse reply-to: {e}")))?;
        builder = builder.reply_to(addr);
    }
    if let Some(irt) = &outgoing.in_reply_to {
        builder = builder.header(InReplyTo::from(irt.clone()));
    }
    if let Some(refs) = &outgoing.references {
        builder = builder.header(References::from(refs.clone()));
    }

    let body = build_body(&outgoing.html, &outgoing.text)?;

    let message = if outgoing.attachments.is_empty() {
        match body {
            MessageBody::Multi(mp) => builder.multipart(mp),
            MessageBody::Single(sp) => builder.singlepart(sp),
        }
    } else {
        let mut mixed = match body {
            MessageBody::Multi(mp) => MultiPart::mixed().multipart(mp),
            MessageBody::Single(sp) => MultiPart::mixed().singlepart(sp),
        };
        for a in &outgoing.attachments {
            mixed = mixed.singlepart(build_attachment_part(a)?);
        }
        builder.multipart(mixed)
    };

    message.map_err(|e| Error::Smtp(format!("build message: {e}")))
}

enum MessageBody {
    Multi(MultiPart),
    Single(SinglePart),
}

/// A single inline image extracted from an HTML body's `data:` URI.
pub(crate) struct InlineImage {
    pub(crate) cid: String,
    pub(crate) content_type: String,
    pub(crate) bytes: Vec<u8>,
}

/// Scan the HTML for `data:image/...;base64,...` URIs in img tags, extract
/// each one as an inline image with a generated Content-ID, and replace the
/// `src="data:..."` with `src="cid:<generated-id>"`. This is required for
/// Gmail (and many other clients) to render inline photos — Gmail strips
/// `data:` URIs in HTML email for security.
pub(crate) fn extract_inline_images(html: &str) -> (String, Vec<InlineImage>) {
    let mut out = String::with_capacity(html.len());
    let mut images: Vec<InlineImage> = Vec::new();
    let mut counter: u64 = 0;
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);

    // Walk the HTML, replacing every `data:image/*;base64,XXXX` URI with a
    // generated `cid:` reference. We match on the literal prefix so we don't
    // need a regex dependency.
    let mut rest = html;
    while let Some(idx) = rest.find("data:image/") {
        out.push_str(&rest[..idx]);
        let candidate = &rest[idx..];
        // Parse the mime subtype (e.g. "jpeg", "png"). Stop at ';' or ',' or '"'.
        let after_prefix = &candidate["data:image/".len()..];
        let subtype_end = after_prefix
            .find(|c: char| c == ';' || c == ',' || c == '"' || c == '\'')
            .unwrap_or(after_prefix.len());
        let subtype = &after_prefix[..subtype_end];
        if subtype.is_empty() {
            // Not a real data URI — copy the literal and advance past `data:image/`.
            out.push_str(&candidate[.."data:image/".len()]);
            rest = &candidate["data:image/".len()..];
            continue;
        }
        // Find the comma that separates the header from the base64 payload.
        let comma_off = match candidate.find(',') {
            Some(c) => c,
            None => {
                // Malformed — preserve as-is.
                out.push_str(candidate);
                rest = "";
                break;
            }
        };
        let header = &candidate[..comma_off];
        // Only handle base64-encoded URIs (the common case for canvas/blob/paste).
        if !header.contains(";base64") {
            out.push_str(&candidate[..comma_off + 1]);
            rest = &candidate[comma_off + 1..];
            continue;
        }
        // Find the end of the base64 payload: quote, whitespace, or end-of-string.
        let payload_start = comma_off + 1;
        let payload_end_rel = candidate[payload_start..]
            .find(|c: char| c == '"' || c == '\'' || c == ' ' || c == '\n' || c == '\r' || c == '\t' || c == '>')
            .unwrap_or(candidate.len() - payload_start);
        let b64_payload = &candidate[payload_start..payload_start + payload_end_rel];
        let bytes = match b64_decode(b64_payload) {
            Some(b) => b,
            None => {
                // Couldn't decode — leave the URI untouched.
                out.push_str(&candidate[..payload_start + payload_end_rel]);
                rest = &candidate[payload_start + payload_end_rel..];
                continue;
            }
        };
        // Generate a unique Content-ID for this image (with a host-like suffix
        // to satisfy RFC 2392 / RFC 5322 angle-addr-like syntax).
        counter += 1;
        let cid = format!("inline-{nanos}-{counter}@blesus.local");
        let ext = match subtype {
            "jpeg" | "jpg" => "jpeg",
            "png" => "png",
            "gif" => "gif",
            "webp" => "webp",
            "svg+xml" | "svg" => "svg+xml",
            other => other,
        };
        images.push(InlineImage {
            cid: cid.clone(),
            content_type: format!("image/{ext}"),
            bytes,
        });
        // Write the cid: replacement in place of the data: URI.
        out.push_str("cid:");
        out.push_str(&cid);
        rest = &candidate[payload_start + payload_end_rel..];
    }
    out.push_str(rest);
    (out, images)
}

/// Minimal Base64 decoder (RFC 4648 §4) — tolerates whitespace and missing
/// padding. Returns None on invalid input.
fn b64_decode(s: &str) -> Option<Vec<u8>> {
    let mut out: Vec<u8> = Vec::with_capacity(s.len() * 3 / 4);
    let mut buf: u32 = 0;
    let mut bits: u32 = 0;
    for ch in s.bytes() {
        let v: u32 = match ch {
            b'A'..=b'Z' => (ch - b'A') as u32,
            b'a'..=b'z' => (ch - b'a' + 26) as u32,
            b'0'..=b'9' => (ch - b'0' + 52) as u32,
            b'+' => 62,
            b'/' => 63,
            b'=' => break,
            b' ' | b'\n' | b'\r' | b'\t' => continue,
            _ => return None,
        };
        buf = (buf << 6) | v;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push(((buf >> bits) & 0xFF) as u8);
        }
    }
    Some(out)
}

/// Build a SinglePart for an inline image with Content-ID and inline disposition.
fn build_inline_image_part(img: &InlineImage) -> Result<SinglePart> {
    let content_type = ContentType::parse(&img.content_type)
        .map_err(|e| Error::Smtp(format!("parse inline image content-type {}: {e}", img.content_type)))?;
    let cid_header = ContentId::from(format!("<{}>", img.cid));
    Ok(SinglePart::builder()
        .header(content_type)
        .header(cid_header)
        .header(ContentDisposition::inline())
        .body(img.bytes.clone()))
}

fn build_body(html: &Option<String>, text: &Option<String>) -> Result<MessageBody> {
    match (html, text) {
        (Some(h), Some(t)) => {
            let (h_rewritten, inline_images) = extract_inline_images(h);
            let html_part = SinglePart::builder()
                .header(ContentType::TEXT_HTML)
                .body(h_rewritten);
            let text_part = SinglePart::builder()
                .header(ContentType::TEXT_PLAIN)
                .body(t.clone());
            if inline_images.is_empty() {
                Ok(MessageBody::Multi(
                    MultiPart::alternative()
                        .singlepart(text_part)
                        .singlepart(html_part),
                ))
            } else {
                // Wrap HTML + inline images in multipart/related, then
                // combine with the text alternative.
                let mut related = MultiPart::related().singlepart(html_part);
                for img in &inline_images {
                    related = related.singlepart(build_inline_image_part(img)?);
                }
                Ok(MessageBody::Multi(
                    MultiPart::alternative()
                        .singlepart(text_part)
                        .multipart(related),
                ))
            }
        }
        (Some(h), None) => {
            let (h_rewritten, inline_images) = extract_inline_images(h);
            let html_part = SinglePart::builder()
                .header(ContentType::TEXT_HTML)
                .body(h_rewritten);
            if inline_images.is_empty() {
                Ok(MessageBody::Single(html_part))
            } else {
                let mut related = MultiPart::related().singlepart(html_part);
                for img in &inline_images {
                    related = related.singlepart(build_inline_image_part(img)?);
                }
                Ok(MessageBody::Multi(related))
            }
        }
        (None, Some(t)) => Ok(MessageBody::Single(
            SinglePart::builder()
                .header(ContentType::TEXT_PLAIN)
                .body(t.clone()),
        )),
        (None, None) => Err(Error::Smtp("message must have html or text body".into())),
    }
}

/// Senders often don't say what a file is, so the name is used.
fn type_for(filename: &str) -> &'static str {
    match filename.rsplit('.').next().unwrap_or_default().to_ascii_lowercase().as_str() {
        "pdf" => "application/pdf",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "heic" => "image/heic",
        "svg" => "image/svg+xml",
        "txt" | "log" | "md" => "text/plain",
        "html" | "htm" => "text/html",
        "csv" => "text/csv",
        "ics" => "text/calendar",
        "vcf" => "text/vcard",
        "json" => "application/json",
        "zip" => "application/zip",
        "doc" => "application/msword",
        "docx" => "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "xls" => "application/vnd.ms-excel",
        "xlsx" => "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "ppt" => "application/vnd.ms-powerpoint",
        "pptx" => "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        "mp3" => "audio/mpeg",
        "m4a" => "audio/mp4",
        "wav" => "audio/wav",
        "mp4" => "video/mp4",
        "mov" => "video/quicktime",
        _ => "application/octet-stream",
    }
}

fn build_attachment_part(a: &OutgoingAttachment) -> Result<SinglePart> {
    let bytes = std::fs::read(&a.path)?;
    let ct_str = a
        .content_type
        .as_deref()
        .filter(|ct| !ct.is_empty() && *ct != "application/octet-stream")
        .unwrap_or_else(|| type_for(&a.filename));
    let content_type = ContentType::parse(ct_str)
        .or_else(|_| ContentType::parse("application/octet-stream"))
        .map_err(|e| Error::Smtp(format!("parse content-type {ct_str}: {e}")))?;
    Ok(Attachment::new(a.filename.clone()).body(bytes, content_type))
}
