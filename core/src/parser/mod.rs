use std::collections::HashMap;

use base64::{engine::general_purpose, Engine as _};
use mail_parser::{Message, MessageParser, MimeHeaders};

use crate::error::{Error, Result};
use crate::imap::types::{Attachment, MessageBody, UnsubscribeInfo};

/// A `data:` address for a part that holds a picture. Some senders label their
/// pictures as plain data, so the first bytes are looked at too.
fn picture(part: &mail_parser::MessagePart<'_>) -> Option<String> {
    let contents = part.contents();
    let labelled = part
        .content_type()
        .filter(|ct| ct.ctype().eq_ignore_ascii_case("image"))
        .and_then(|ct| ct.subtype())
        .map(str::to_ascii_lowercase)
        .filter(|sub| sub.bytes().all(|b| b.is_ascii_alphanumeric() || b"+-._".contains(&b)));
    let kind = labelled.or_else(|| {
        let found = match contents {
            [0x89, b'P', b'N', b'G', ..] => "png",
            [0xff, 0xd8, 0xff, ..] => "jpeg",
            [b'G', b'I', b'F', b'8', ..] => "gif",
            [b'R', b'I', b'F', b'F', _, _, _, _, b'W', b'E', b'B', b'P', ..] => "webp",
            _ => return None,
        };
        Some(found.to_string())
    })?;
    (!contents.is_empty()).then(|| format!("data:image/{kind};base64,{}", general_purpose::STANDARD.encode(contents)))
}

/// The message as one page. Apple Mail and others send text, picture, more
/// text as separate parts, which all belong to it in that order.
fn page(parsed: &Message<'_>) -> Option<String> {
    let mut page = String::new();
    for (position, &id) in parsed.html_body.iter().enumerate() {
        if let Some(text) = parsed.body_html(position) {
            page.push_str(&text);
        } else if let Some(source) = parsed.parts.get(id).and_then(picture) {
            page.push_str(&format!("<img src=\"{source}\" style=\"max-width:100%\">"));
        }
    }
    (!page.is_empty()).then_some(page)
}

fn percent_decoded(text: &str) -> String {
    let mut bytes = Vec::with_capacity(text.len());
    let mut rest = text.as_bytes();
    while let [first, tail @ ..] = rest {
        let code = match (first, tail) {
            (b'%', [a, b, ..]) => std::str::from_utf8(&[*a, *b]).ok().and_then(|hex| u8::from_str_radix(hex, 16).ok()),
            _ => None,
        };
        bytes.push(code.unwrap_or(*first));
        rest = if code.is_some() { &tail[2..] } else { tail };
    }
    String::from_utf8_lossy(&bytes).into_owned()
}

/// Longer than any real Content-ID, even percent-encoded.
const LONGEST_ID: usize = 1000;
/// How much the pictures may add to a page. One email can name the same
/// picture thousands of times.
const MOST_EMBEDDED: usize = 40 * 1024 * 1024;

/// Puts the pictures a page refers to by `cid:` into the page itself.
fn embed(html: &str, pictures: &HashMap<String, String>) -> String {
    let lower = html.to_ascii_lowercase();
    let (mut out, mut done) = (String::with_capacity(html.len()), 0);
    let mut room = MOST_EMBEDDED;
    // Where the next name ends. Found once however many "cid:" come before it,
    // or a page full of them is read over and over.
    let ends = |b: &u8| b"\"'>) \t\r\n".contains(b);
    let mut stop = 0;
    for (at, _) in lower.match_indices("cid:") {
        if at < done {
            continue;
        }
        let from = at + 4;
        if stop < from {
            stop = html.as_bytes()[from..].iter().position(ends).map_or(html.len(), |found| from + found);
        }
        if stop - from > LONGEST_ID {
            continue;
        }
        if let Some(source) = pictures.get(&percent_decoded(&html[from..stop])).filter(|source| source.len() <= room) {
            room -= source.len();
            out.push_str(&html[done..at]);
            out.push_str(source);
            done = stop;
        }
    }
    out.push_str(&html[done..]);
    out
}

/// A part's type goes into pages the app builds, so only a plain one is kept.
fn plain_type(kind: String) -> String {
    let word = |part: &str| !part.is_empty() && part.bytes().all(|b| b.is_ascii_alphanumeric() || b"+-._".contains(&b));
    match kind.split_once('/') {
        Some((main, sub)) if word(main) && word(sub) => kind,
        None if word(&kind) => kind,
        _ => "application/octet-stream".to_string(),
    }
}

pub fn parse_raw(bytes: &[u8], uid: u32) -> Result<MessageBody> {
    let parsed = MessageParser::default()
        .parse(bytes)
        .ok_or_else(|| Error::Parse("mail-parser returned None".into()))?;

    let text = parsed.body_text(0).map(|b| b.into_owned());

    let mut attachments = Vec::new();
    for (idx, part) in parsed.attachments().enumerate() {
        let filename = part.attachment_name().map(str::to_string);
        let content_type = part
            .content_type()
            .map(|ct| match ct.subtype() {
                Some(sub) => format!("{}/{}", ct.ctype(), sub),
                None => ct.ctype().to_string(),
            })
            .unwrap_or_else(|| "application/octet-stream".to_string());
        attachments.push(Attachment {
            index: idx as u32,
            filename,
            content_type: plain_type(content_type),
            size: part.contents().len() as u64,
        });
    }

    // Pictures referred to by Content-ID become part of the HTML, so that it
    // shows whole in the viewer and composer (no broken <img src="cid:…">).
    let pictures: HashMap<String, String> = parsed
        .parts
        .iter()
        .filter_map(|part| {
            let id = part.content_id()?.trim_matches(|c: char| c == '<' || c == '>');
            (!id.is_empty()).then_some(())?;
            Some((id.to_string(), picture(part)?))
        })
        .collect();
    let html = page(&parsed).map(|html| embed(&html, &pictures));

    // `header_raw` returns the unparsed header value — important here because
    // mail-parser may try to structure List-Unsubscribe as addresses or as a
    // URI list, and `.as_text()` would return None in that case. The raw
    // bytes are what we need to parse against RFC 2369 / 8058 ourselves.
    let lu = parsed.header_raw("List-Unsubscribe").unwrap_or("");
    let lup = parsed.header_raw("List-Unsubscribe-Post").unwrap_or("");
    let unsubscribe = extract_unsubscribe(lu, lup);

    let reply_to = parsed
        .reply_to()
        .map(|list| list.iter().filter_map(|a| a.address.as_deref()).collect::<Vec<_>>().join(", "))
        .filter(|list| !list.is_empty());

    Ok(MessageBody {
        uid,
        html,
        text,
        headers: reply_to.into_iter().map(|list| ("Reply-To".to_string(), list)).collect(),
        attachments,
        unsubscribe,
    })
}

/// Parse a `List-Unsubscribe` header into mailto / https URIs. Per RFC 2369
/// the header value is one or more angle-bracketed URIs separated by commas.
/// Order matters — the left-most URI is the sender's preferred method — but
/// we surface both so the UI can pick the path with the best UX.
fn extract_unsubscribe(
    list_unsubscribe: &str,
    list_unsubscribe_post: &str,
) -> Option<UnsubscribeInfo> {
    let header = list_unsubscribe.trim();
    if header.is_empty() {
        return None;
    }

    let mut mailto: Option<String> = None;
    let mut http: Option<String> = None;

    // Split on commas outside `<...>` groups. The grammar is simple enough
    // that a state machine is overkill — angle brackets never nest in this
    // header.
    let mut depth = 0usize;
    let mut start = 0usize;
    let bytes = header.as_bytes();
    for (i, &b) in bytes.iter().enumerate() {
        match b {
            b'<' => depth += 1,
            b'>' => depth = depth.saturating_sub(1),
            b',' if depth == 0 => {
                take_uri(&header[start..i], &mut mailto, &mut http);
                start = i + 1;
            }
            _ => {}
        }
    }
    take_uri(&header[start..], &mut mailto, &mut http);

    if mailto.is_none() && http.is_none() {
        return None;
    }

    // One-click per RFC 8058 §3.1: header must contain the literal
    // `List-Unsubscribe=One-Click`. Only valid when an https URI exists —
    // mailto one-click isn't a thing.
    let one_click = http
        .as_deref()
        .is_some_and(|u| u.to_ascii_lowercase().starts_with("https://"))
        && list_unsubscribe_post
            .split(',')
            .any(|p| p.trim().eq_ignore_ascii_case("List-Unsubscribe=One-Click"));

    Some(UnsubscribeInfo {
        mailto,
        http,
        one_click,
    })
}

fn take_uri(raw: &str, mailto: &mut Option<String>, http: &mut Option<String>) {
    let trimmed = raw.trim().trim_start_matches('<').trim_end_matches('>').trim();
    if trimmed.is_empty() {
        return;
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower.starts_with("mailto:") && mailto.is_none() {
        *mailto = Some(trimmed.to_string());
    } else if (lower.starts_with("https://") || lower.starts_with("http://"))
        && http.is_none()
    {
        *http = Some(trimmed.to_string());
    }
}

pub fn extract_attachment(bytes: &[u8], index: u32) -> Result<Vec<u8>> {
    let parsed = MessageParser::default()
        .parse(bytes)
        .ok_or_else(|| Error::Parse("mail-parser returned None".into()))?;
    let part = parsed
        .attachment(index as usize)
        .ok_or_else(|| Error::Parse(format!("attachment index {index} out of range")))?;
    Ok(part.contents().to_vec())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A one-pixel PNG, base64.
    const PIXEL: &str = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

    fn part(headers: &str, content: &str) -> String {
        format!("{headers}\r\n\r\n{content}\r\n")
    }

    fn multipart(kind: &str, boundary: &str, parts: &[String]) -> String {
        let body: String = parts.iter().map(|p| format!("--{boundary}\r\n{p}")).collect();
        format!("Content-Type: multipart/{kind}; boundary={boundary}\r\n\r\n{body}--{boundary}--\r\n")
    }

    fn text(kind: &str, content: &str) -> String {
        part(&format!("Content-Type: text/{kind}; charset=utf-8"), content)
    }

    fn image(kind: &str, extra: &str) -> String {
        part(&format!("Content-Type: {kind}\r\nContent-Transfer-Encoding: base64{extra}"), PIXEL)
    }

    /// How many pictures the parsed message shows within its text.
    fn pictures(mime: String) -> usize {
        let message = format!("From: a@b.example\r\nSubject: x\r\nMIME-Version: 1.0\r\n{mime}");
        let html = parse_raw(message.as_bytes(), 1).unwrap().html.unwrap_or_default();
        html.matches("data:image/png;base64,iVBOR").count()
    }

    #[test]
    fn a_hostile_page_cannot_grow_without_end() {
        let pictures = HashMap::from([("a".to_string(), "x".repeat(1024 * 1024))]);
        assert!(embed(&"<img src=cid:a>".repeat(5000), &pictures).len() <= MOST_EMBEDDED + 100_000);
        // Read once each, not to the end of the page every time.
        let flood = "cid:".repeat(1_000_000);
        assert_eq!(embed(&flood, &pictures), flood);
        assert_eq!(plain_type("image/png\"><script".into()), "application/octet-stream");
    }

    #[test]
    fn pictures_sent_inside_a_message_are_shown_in_it() {
        let gmail = multipart("related", "r", &[
            text("html", "<p>Hi</p><img src=\"cid:ii_abc\">"),
            image("image/png", "\r\nContent-ID: <ii_abc>"),
        ]);
        assert_eq!(pictures(gmail), 1, "referred to by cid");

        let untyped = multipart("related", "r", &[
            text("html", "<img src=\"cid:image001.png@01DB\">"),
            image("application/octet-stream; name=image001.png", "\r\nContent-ID: <image001.png@01DB>"),
        ]);
        assert_eq!(pictures(untyped), 1, "not labelled as a picture");

        let encoded = multipart("related", "r", &[
            text("html", "<img src=\"CID:part1%40mail\">"),
            image("image/png", "\r\nContent-ID: <part1@mail>"),
        ]);
        assert_eq!(pictures(encoded), 1, "written another way");

        // iPhone and Apple Mail: text, picture, text, with nothing referring to it.
        let apple = multipart("mixed", "m", &[
            text("html", "<p>Before</p>"),
            image("image/png; name=IMG_1.png", "\r\nContent-Disposition: inline; filename=IMG_1.png"),
            text("html", "<p>After</p>"),
        ]);
        let shown = parse_raw(format!("MIME-Version: 1.0\r\n{apple}").as_bytes(), 1).unwrap().html.unwrap();
        let at = |needle: &str| shown.find(needle).unwrap_or_else(|| panic!("{needle} missing from {shown}"));
        assert!(at("Before") < at("data:image/png") && at("data:image/png") < at("After"), "{shown}");

        let plain = multipart("mixed", "m", &[
            text("plain", "Look at this <b>:\r\nsee"),
            image("image/png", "\r\nContent-Disposition: inline"),
        ]);
        assert_eq!(pictures(plain), 1, "plain text with a picture");

        let attached = multipart("mixed", "m", &[
            text("html", "<p>See attached</p>"),
            image("image/png", "\r\nContent-Disposition: attachment; filename=scan.png"),
        ]);
        assert_eq!(pictures(attached), 0, "an attachment stays an attachment");
    }
}
