//! ManageSieve (RFC 5804): the filtering scripts that a mail server runs on
//! arriving mail. Each call makes its own connection, always encrypted.

use std::time::Duration;

use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;
use serde::Serialize;
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::time::timeout;

use crate::error::{Error, Result};
use crate::imap::client::{open_tcp, tls_handshake, Wire};
use crate::imap::types::{ImapConfig, ImapSecurity};
use crate::secrets::{self, Use};

/// A wrong port usually says nothing at all, so this is short.
const GREETING_TIMEOUT: Duration = Duration::from_secs(10);
const TIMEOUT: Duration = Duration::from_secs(30);
/// Far beyond any real script; stops a misbehaving server filling memory.
const MOST_BYTES: usize = 1024 * 1024;
const MOST_LINES: usize = 2000;

#[derive(Debug, PartialEq, Serialize)]
pub struct Script {
    pub name: String,
    /// The one the server is running. At most one is.
    pub active: bool,
}

#[derive(Debug, PartialEq)]
enum Token {
    /// A quoted string or literal.
    Text(String),
    /// A bare word such as OK or ACTIVE, or a parenthesis.
    Word(String),
}

#[derive(Debug)]
struct Response {
    /// The lines before the closing OK.
    data: Vec<Vec<Token>>,
}

fn error(message: impl Into<String>) -> Error {
    Error::Sieve(message.into())
}

struct Connection<S> {
    stream: BufReader<S>,
}

impl<S: AsyncRead + AsyncWrite + Unpin> Connection<S> {
    fn new(stream: S) -> Self {
        Self { stream: BufReader::new(stream) }
    }

    async fn raw_line(&mut self) -> Result<String> {
        let mut line = Vec::new();
        (&mut self.stream).take(MOST_BYTES as u64).read_until(b'\n', &mut line).await?;
        if line.pop() != Some(b'\n') {
            return Err(error("connect: the server closed the connection"));
        }
        if line.last() == Some(&b'\r') {
            line.pop();
        }
        Ok(String::from_utf8_lossy(&line).into_owned())
    }

    /// One logical line, which literals can stretch over several.
    async fn tokens(&mut self) -> Result<Vec<Token>> {
        let mut tokens = Vec::new();
        let mut size = 0;
        loop {
            let line = self.raw_line().await?;
            let Some(length) = split(&line, &mut tokens)? else {
                return Ok(tokens);
            };
            size += length;
            if size > MOST_BYTES {
                return Err(error("the server sent more than a script can hold"));
            }
            let mut literal = vec![0; length];
            self.stream.read_exact(&mut literal).await?;
            tokens.push(Token::Text(String::from_utf8_lossy(&literal).into_owned()));
        }
    }

    /// Reads up to the OK, NO or BYE that ends an answer.
    async fn response(&mut self) -> Result<Response> {
        let mut data = Vec::new();
        loop {
            let tokens = self.tokens().await?;
            let status = match tokens.first() {
                Some(Token::Word(word)) => word.to_ascii_uppercase(),
                _ => String::new(),
            };
            match status.as_str() {
                "OK" => return Ok(Response { data }),
                // The server's own words, a script's syntax error say.
                "NO" | "BYE" => {
                    let said = message(&tokens);
                    return Err(error(if said.is_empty() { "the server refused".into() } else { said }));
                }
                _ if data.len() < MOST_LINES => data.push(tokens),
                _ => return Err(error("the server sent too much")),
            }
        }
    }

    async fn command(&mut self, command: &str) -> Result<Response> {
        let out = format!("{command}\r\n");
        self.stream.get_mut().write_all(out.as_bytes()).await?;
        self.stream.get_mut().flush().await?;
        self.response().await
    }

    async fn login(&mut self, username: &str, password: &str) -> Result<()> {
        let credentials = BASE64.encode(format!("\0{username}\0{password}"));
        self.command(&format!("AUTHENTICATE \"PLAIN\" \"{credentials}\""))
            .await
            .map(|_| ())
            .map_err(|e| match e {
                Error::Sieve(said) => error(format!("login failed: {said}")),
                other => other,
            })
    }
}

/// Adds a line's tokens. A length means a literal of that size comes next, and
/// then more of the same line.
fn split(line: &str, tokens: &mut Vec<Token>) -> Result<Option<usize>> {
    let mut chars = line.chars().peekable();
    while let Some(&c) = chars.peek() {
        match c {
            ' ' => {
                chars.next();
            }
            '(' | ')' => {
                chars.next();
                tokens.push(Token::Word(c.to_string()));
            }
            '"' => {
                chars.next();
                let mut text = String::new();
                loop {
                    match chars.next() {
                        Some('"') => break,
                        Some('\\') => text.extend(chars.next()),
                        Some(c) => text.push(c),
                        None => return Err(error("the server sent an unfinished string")),
                    }
                }
                tokens.push(Token::Text(text));
            }
            '{' => {
                let rest: String = chars.collect();
                let length = rest[1..].strip_suffix('}').map(|n| n.trim_end_matches('+'));
                return match length.and_then(|n| n.parse::<usize>().ok()) {
                    Some(length) if length <= MOST_BYTES => Ok(Some(length)),
                    _ => Err(error("the server sent a length that can't be read")),
                };
            }
            _ => {
                let mut word = String::new();
                while let Some(&c) = chars.peek().filter(|c| !matches!(c, ' ' | '(' | ')')) {
                    word.push(c);
                    chars.next();
                }
                tokens.push(Token::Word(word));
            }
        }
    }
    Ok(None)
}

/// The human-readable part of a status line, past any "(CODE …)".
fn message(tokens: &[Token]) -> String {
    let mut depth = 0;
    for token in &tokens[1..] {
        match token {
            Token::Word(w) if w == "(" => depth += 1,
            Token::Word(w) if w == ")" => depth -= 1,
            Token::Text(text) if depth == 0 => return text.trim().to_string(),
            _ => {}
        }
    }
    String::new()
}

/// A script name as a quoted string. Line breaks would start a new command.
fn quoted(name: &str) -> Result<String> {
    if name.is_empty() || name.len() > 256 || name.chars().any(char::is_control) {
        return Err(error("give the script a short name on one line"));
    }
    Ok(format!("\"{}\"", name.replace('\\', "\\\\").replace('"', "\\\"")))
}

type Secure = Connection<tokio_native_tls::TlsStream<Wire>>;

async fn open(config: &ImapConfig) -> Result<Secure> {
    let connect = |e: Error| match e {
        Error::Sieve(said) if said.starts_with("connect:") => error(said),
        other => error(format!("connect: {other}")),
    };
    let tcp = timeout(GREETING_TIMEOUT, open_tcp(config, TIMEOUT))
        .await
        .map_err(|_| error("connect: timed out"))?
        .map_err(connect)?;
    let secured = async {
        match config.security {
            ImapSecurity::Ssl => {
                let mut connection = Connection::new(tls_handshake(&config.host, tcp).await?);
                connection.response().await?;
                Ok(connection)
            }
            ImapSecurity::StartTls => {
                let mut plain = Connection::new(tcp);
                let greeting = plain.response().await?;
                let offered = greeting.data.iter().any(|line| {
                    matches!(line.first(), Some(Token::Text(name)) if name.eq_ignore_ascii_case("STARTTLS"))
                });
                if !offered {
                    return Err(error("connect: the server doesn't offer STARTTLS on this port"));
                }
                plain.command("STARTTLS").await?;
                // Anything already waiting came unencrypted and mustn't be
                // taken for the server's answer afterwards.
                if !plain.stream.buffer().is_empty() {
                    return Err(error("connect: unexpected data before encryption"));
                }
                let mut connection = Connection::new(tls_handshake(&config.host, plain.stream.into_inner()).await?);
                connection.response().await?;
                Ok(connection)
            }
            ImapSecurity::None => Err(Error::Config("choose SSL or STARTTLS".into())),
        }
    };
    let mut connection = timeout(GREETING_TIMEOUT, secured)
        .await
        .map_err(|_| error("connect: the server didn't answer"))?
        .map_err(connect)?;
    let password = secrets::reveal(&config.password, Use::imap(&config.host)).await?;
    timeout(TIMEOUT, connection.login(&config.username, &password))
        .await
        .map_err(|_| error("login timed out"))??;
    Ok(connection)
}

/// Signs in, runs one command, and says goodbye.
async fn run(config: &ImapConfig, command: String) -> Result<Response> {
    let mut connection = open(config).await?;
    let response = timeout(TIMEOUT, connection.command(&command))
        .await
        .map_err(|_| error("the server took too long"))?;
    let _ = timeout(Duration::from_secs(2), connection.command("LOGOUT")).await;
    response
}

fn scripts(data: &[Vec<Token>]) -> Vec<Script> {
    data.iter()
        .filter_map(|line| match line.first() {
            Some(Token::Text(name)) => Some(Script {
                name: name.clone(),
                active: matches!(line.get(1), Some(Token::Word(w)) if w.eq_ignore_ascii_case("ACTIVE")),
            }),
            _ => None,
        })
        .collect()
}

#[derive(Debug, Serialize)]
pub struct Listing {
    pub scripts: Vec<Script>,
    /// What the server's Sieve can do: "fileinto", "vacation" and so on.
    pub extensions: Vec<String>,
}

fn extensions(data: &[Vec<Token>]) -> Vec<String> {
    data.iter()
        .find_map(|line| match line.as_slice() {
            [Token::Text(name), Token::Text(value)] if name.eq_ignore_ascii_case("SIEVE") => {
                Some(value.split_whitespace().map(str::to_string).collect())
            }
            _ => None,
        })
        .unwrap_or_default()
}

pub async fn list(config: &ImapConfig) -> Result<Listing> {
    let mut connection = open(config).await?;
    let slow = |_| error("the server took too long");
    let capable = timeout(TIMEOUT, connection.command("CAPABILITY")).await.map_err(slow)?;
    let listed = timeout(TIMEOUT, connection.command("LISTSCRIPTS")).await.map_err(slow)?;
    let _ = timeout(Duration::from_secs(2), connection.command("LOGOUT")).await;
    Ok(Listing {
        scripts: scripts(&listed?.data),
        // Only decides which choices the editor offers, so it may be missing.
        extensions: capable.map(|answer| extensions(&answer.data)).unwrap_or_default(),
    })
}

pub async fn get(config: &ImapConfig, name: &str) -> Result<String> {
    let response = run(config, format!("GETSCRIPT {}", quoted(name)?)).await?;
    match response.data.first().and_then(|line| line.first()) {
        Some(Token::Text(script)) => Ok(script.clone()),
        _ => Err(error("the server didn't send the script")),
    }
}

/// Creates or replaces a script. The server checks it first and says what's
/// wrong with it.
pub async fn put(config: &ImapConfig, name: &str, script: &str) -> Result<()> {
    if script.len() > MOST_BYTES {
        return Err(error("that script is too long"));
    }
    // Sieve lines end in CRLF.
    let script = script.replace("\r\n", "\n").replace('\n', "\r\n");
    run(config, format!("PUTSCRIPT {} {{{}+}}\r\n{script}", quoted(name)?, script.len())).await?;
    Ok(())
}

/// Makes `name` the script the server runs. None turns filtering off.
pub async fn activate(config: &ImapConfig, name: Option<&str>) -> Result<()> {
    let name = match name {
        Some(name) => quoted(name)?,
        None => "\"\"".into(),
    };
    run(config, format!("SETACTIVE {name}")).await?;
    Ok(())
}

/// The server won't delete the script it's running.
pub async fn delete(config: &ImapConfig, name: &str) -> Result<()> {
    run(config, format!("DELETESCRIPT {}", quoted(name)?)).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn read(answer: &str) -> Result<Response> {
        let (mut server, client) = tokio::io::duplex(1 << 16);
        server.write_all(answer.as_bytes()).await.unwrap();
        drop(server);
        Connection::new(client).response().await
    }

    #[tokio::test]
    async fn reads_scripts_literals_and_refusals() {
        let list = read("\"Black List\" ACTIVE\r\n{5}\r\nother\r\n\"with \\\"quotes\\\"\"\r\nOK \"Listed\"\r\n").await.unwrap();
        assert_eq!(
            scripts(&list.data),
            [
                Script { name: "Black List".into(), active: true },
                Script { name: "other".into(), active: false },
                Script { name: "with \"quotes\"".into(), active: false },
            ]
        );
        let got = read("{23}\r\nif true {\r\n  keep;\r\n}\r\n\r\nOK\r\n").await.unwrap();
        assert_eq!(got.data[0], [Token::Text("if true {\r\n  keep;\r\n}\r\n".into())]);
        let refused = read("NO (NONEXISTENT \"x\") \"line 1: unknown command\"\r\n").await.unwrap_err();
        assert_eq!(refused.to_string(), "sieve: line 1: unknown command");
        assert!(read("{999999999}\r\n").await.is_err());
        assert!(read("\"cut off").await.is_err());
    }

    #[test]
    fn a_name_cannot_smuggle_in_a_command() {
        assert_eq!(quoted("a \"b\" \\c").unwrap(), "\"a \\\"b\\\" \\\\c\"");
        for bad in ["", "x\r\nDELETESCRIPT \"y\"", &"n".repeat(300)] {
            assert!(quoted(bad).is_err(), "{bad:?}");
        }
    }
}
