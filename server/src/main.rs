//! Blesus in a browser: a self-hosted, multi-user mail client.
//!
//! The screens are the desktop app's. This answers the commands they would
//! send to the desktop's Rust side, keeping each user's data apart.

mod ai;
mod invoke;
mod net;
mod outbox;
mod push;
mod space;
mod sql;
mod sync;
mod totp;
mod users;
mod web;

use std::collections::HashMap;
use std::io::Write;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Instant;

use aes_gcm::aead::rand_core::RngCore;
use aes_gcm::aead::OsRng;
use tokio::sync::{Mutex, Notify, OnceCell};

use crate::space::Space;
use crate::users::{Limiter, User, Users};

const SQLITE_MEMORY: i64 = 1024 * 1024 * 1024;

pub struct App {
    users: Users,
    data: PathBuf,
    key: [u8; 32],
    spaces: Mutex<HashMap<i64, Arc<OnceCell<Arc<Space>>>>>,
    limiter: Limiter,
    /// Each password check takes a good deal of memory, so only a couple run at
    /// once however many sign-ins arrive.
    hashing: tokio::sync::Semaphore,
    /// Proves whoever creates the first admin can read the server's log.
    setup_code: Mutex<Option<String>>,
    behind_proxy: bool,
    secure_cookie: bool,
    allow_private: bool,
    started: Instant,
    /// Set when a model runs beside the server.
    ai: Option<ai::Ai>,
    push: push::Push,
    /// Brings the next sync pass forward.
    wake: Arc<Notify>,
    /// Sends what's waiting now rather than at the next look.
    outbox: Notify,
}

impl App {
    async fn space(&self, user: &User) -> Result<Arc<Space>, String> {
        // Only this user's own requests wait while their space is opened.
        let slot = self.spaces.lock().await.entry(user.id).or_default().clone();
        slot.get_or_try_init(|| async {
            Space::open(&self.data, user.id, user.quota_mb, &self.key).await.map(Arc::new)
        })
        .await
        .cloned()
    }

    async fn close_space(&self, user_id: i64) {
        let slot = self.spaces.lock().await.remove(&user_id);
        if let Some(space) = slot.as_ref().and_then(|slot| slot.get()) {
            let _ = space.events.send((web::CLOSED.into(), serde_json::Value::Null));
            space.idle.stop_all().await;
        }
    }
}

/// The key that encrypts saved mail passwords, made on first start.
fn server_key(path: &Path) -> Result<[u8; 32], String> {
    use std::io::Write;
    use std::os::unix::fs::OpenOptionsExt;

    if let Ok(bytes) = std::fs::read(path) {
        return bytes.try_into().map_err(|_| format!("{} is damaged", path.display()));
    }
    let mut key = [0u8; 32];
    OsRng.fill_bytes(&mut key);
    std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(path)
        .and_then(|mut file| file.write_all(&key))
        .map_err(|e| format!("can't create {}: {e}", path.display()))?;
    Ok(key)
}

fn env(name: &str, default: &str) -> String {
    std::env::var(name).unwrap_or_else(|_| default.to_string())
}

fn flag(name: &str) -> bool {
    env(name, "") == "1"
}

async fn start() -> Result<(), String> {
    let data = PathBuf::from(env("BLESUS_DATA", "data"));
    std::fs::create_dir_all(&data).map_err(|e| format!("data directory: {e}"))?;
    let key = server_key(&data.join("secret.key"))?;
    let users = Users::open(&data.join("server.db"), &key)?;
    // All of SQLite's memory together. A single row of huge values would
    // otherwise be built in full before its size could be checked.
    unsafe { rusqlite::ffi::sqlite3_hard_heap_limit64(SQLITE_MEMORY) };

    let arguments: Vec<String> = std::env::args().skip(1).collect();
    if let [command, name] = arguments.as_slice() {
        if command == "reset-password" {
            let user = users.by_name(name).ok_or("no such user")?;
            let password = users::token(12);
            users.set_password(user.id, &password)?;
            users.disable_totp(user.id)?;
            users.end_sessions(user.id, None)?;
            println!("New password for {name}: {password}\nTwo-step sign-in was turned off.");
            return Ok(());
        }
    }
    if !arguments.is_empty() {
        return Err("usage: blesus-server [reset-password <username>]".into());
    }

    let public_url = env("BLESUS_PUBLIC_URL", "http://localhost:8080");
    let setup_code = (users.count() == 0).then(|| users::token(9));
    if let Some(code) = &setup_code {
        log::info!("No users yet. Create the admin at {public_url}/#setup={code}");
    }
    let app = Arc::new(App {
        users,
        key,
        push: push::Push::open(&data.join("push.key"), &public_url)?,
        data,
        spaces: Mutex::new(HashMap::new()),
        limiter: Limiter::default(),
        hashing: tokio::sync::Semaphore::new(2),
        setup_code: Mutex::new(setup_code),
        behind_proxy: flag("BLESUS_BEHIND_PROXY"),
        secure_cookie: public_url.starts_with("https://"),
        allow_private: flag("BLESUS_ALLOW_PRIVATE_HOSTS"),
        started: Instant::now(),
        ai: ai::Ai::new(std::env::var("BLESUS_AI_URL").ok()),
        wake: Arc::default(),
        outbox: Notify::new(),
    });

    let web = PathBuf::from(env("BLESUS_WEB", "dist-web"));
    blesus_core::net::set_public_only(!app.allow_private);
    if !web.join("web.html").is_file() {
        return Err(format!("no web files in {} (set BLESUS_WEB)", web.display()));
    }
    let listen = env("BLESUS_LISTEN", "127.0.0.1:8080");
    let listener = tokio::net::TcpListener::bind(&listen).await.map_err(|e| format!("{listen}: {e}"))?;
    log::info!("Blesus server listening on {listen}");
    tokio::spawn(push::watch(app.clone()));
    tokio::spawn(outbox::run(app.clone()));
    if env("BLESUS_SYNC", "") != "0" {
        tokio::spawn(sync::run(app.clone()));
    }
    let service = web::router(app, &web).into_make_service_with_connect_info::<SocketAddr>();
    axum::serve(listener, service)
        .with_graceful_shutdown(async {
            use tokio::signal::unix::{signal, SignalKind};
            let mut terminate = signal(SignalKind::terminate()).expect("signal handler");
            tokio::select! {
                _ = terminate.recv() => {}
                _ = tokio::signal::ctrl_c() => {}
            }
            // Open event streams never end by themselves.
            tokio::spawn(async {
                tokio::time::sleep(std::time::Duration::from_secs(3)).await;
                std::process::exit(0);
            });
        })
        .await
        .map_err(|e| e.to_string())
}

#[tokio::main]
async fn main() {
    // The mail libraries log login commands at debug level.
    env_logger::Builder::from_env(env_logger::Env::default().default_filter_or("info"))
        .filter_module("async_imap", log::LevelFilter::Warn)
        .filter_module("imap_proto", log::LevelFilter::Warn)
        .filter_module("rustls", log::LevelFilter::Warn)
        .filter_module("sqlx", log::LevelFilter::Warn)
        // One entry, one line: fail2ban reads the log, so text from a user or a
        // mail server mustn't be able to start a line of its own.
        .format(|out, record| {
            let message = record.args().to_string().replace(['\n', '\r'], " ");
            writeln!(out, "[{} {:<5} {}] {message}", out.timestamp(), record.level(), record.target())
        })
        .init();
    if let Err(message) = start().await {
        eprintln!("{message}");
        std::process::exit(1);
    }
}
