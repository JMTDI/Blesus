//! CardDAV requests are made here so the password can be added without the
//! window ever having it.

use std::collections::HashMap;

use serde::{Deserialize, Serialize};

use crate::db::known_hosts::origin;
use crate::error::{Error, Result};
use crate::secrets;

/// Room for a very large address book.
const MOST_BYTES: usize = 64 * 1024 * 1024;

#[derive(Debug, Deserialize)]
pub struct Request {
    method: String,
    pub url: String,
    username: String,
    pub password: String,
    #[serde(default)]
    headers: HashMap<String, String>,
    body: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct Response {
    status: u16,
    etag: Option<String>,
    body: String,
}

pub async fn send(request: Request) -> Result<Response> {
    let bad = |what: &str| Error::Config(format!("CardDAV: {what}"));
    if !["PROPFIND", "REPORT", "GET", "PUT", "DELETE"].contains(&request.method.as_str()) {
        return Err(bad("unsupported method"));
    }
    let method = reqwest::Method::from_bytes(request.method.as_bytes()).map_err(|_| bad("method"))?;
    let server = origin(&request.url).ok_or_else(|| bad("not a web address"))?;
    let password = secrets::reveal(&request.password, secrets::Use::carddav(&server)).await?;

    // A redirect elsewhere would not be given the password anyway.
    let same_server = server.clone();
    let client = crate::net::http_client()
        .redirect(reqwest::redirect::Policy::custom(move |attempt| {
            if attempt.previous().len() < 5 && origin(attempt.url().as_str()).as_ref() == Some(&same_server) {
                attempt.follow()
            } else {
                attempt.stop()
            }
        }))
        .build()?;

    let mut builder = client
        .request(method, &request.url)
        .basic_auth(&request.username, Some(&password));
    for (name, value) in &request.headers {
        builder = builder.header(name, value);
    }
    if let Some(body) = request.body {
        builder = builder.body(body);
    }
    let response = builder.send().await?;
    Ok(Response {
        status: response.status().as_u16(),
        etag: response
            .headers()
            .get(reqwest::header::ETAG)
            .and_then(|v| v.to_str().ok())
            .map(str::to_string),
        body: String::from_utf8_lossy(&crate::net::read_capped(response, MOST_BYTES).await?).into_owned(),
    })
}
