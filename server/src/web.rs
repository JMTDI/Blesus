//! The HTTP side: signing in, administration, and passing commands through.

use std::convert::Infallible;
use std::net::SocketAddr;
use std::path::Path as FsPath;
use std::sync::Arc;

use axum::body::Bytes;
use axum::extract::{ConnectInfo, DefaultBodyLimit, FromRequestParts, Path, Request, State};
use axum::http::request::Parts;
use axum::http::{header, HeaderMap, HeaderValue, Method, StatusCode};
use axum::middleware::{self, Next};
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, post, put};
use axum::{Json, Router};
use futures::{Stream, StreamExt};
use serde::Deserialize;
use serde_json::{json, Value};
use tokio::sync::Notify;
use tokio_stream::wrappers::BroadcastStream;
use tower_http::services::{ServeDir, ServeFile};

use crate::space::{self, Space};
use crate::users::{Login, Subscription, User, MIN_PASSWORD, SESSION_DAYS};
use crate::{ai, invoke, push, App};

/// Uploads and cached attachments travel in request bodies.
const BODY_LIMIT: usize = 100 * 1024 * 1024;
/// Everything else is small. A body is read into memory before its handler
/// can refuse it, and signing in needs no account.
const SMALL_BODY_LIMIT: usize = 64 * 1024;
/// A question comes with a handful of emails.
const QUESTION_LIMIT: usize = 1024 * 1024;
const COOKIE: &str = "blesus_session";
/// An event that ends the streams of a space being closed.
pub const CLOSED: &str = "space-closed";

type Shared = Arc<App>;

pub struct Error(StatusCode, String);

impl IntoResponse for Error {
    fn into_response(self) -> Response {
        (self.0, Json(json!({ "error": self.1 }))).into_response()
    }
}

impl From<String> for Error {
    fn from(message: String) -> Self {
        Error(StatusCode::BAD_REQUEST, message)
    }
}

fn denied(message: &str) -> Error {
    Error(StatusCode::UNAUTHORIZED, message.into())
}

type Reply = Result<Json<Value>, Error>;

fn done() -> Reply {
    Ok(Json(json!({ "ok": true })))
}

fn cookie(headers: &HeaderMap) -> Option<String> {
    headers
        .get_all(header::COOKIE)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|value| value.split(';'))
        .filter_map(|pair| pair.trim().split_once('='))
        .find(|(name, _)| *name == COOKIE)
        .map(|(_, value)| value.to_string())
}

/// A signed-in user and the session they're using.
pub struct Signed(User, String);

#[axum::async_trait]
impl FromRequestParts<Shared> for Signed {
    type Rejection = Error;
    async fn from_request_parts(parts: &mut Parts, app: &Shared) -> Result<Self, Error> {
        let token = cookie(&parts.headers).ok_or_else(|| denied("Sign in first."))?;
        let user = app.users.session_user(&token).ok_or_else(|| denied("Sign in first."))?;
        Ok(Signed(user, token))
    }
}

pub struct Admin(User);

#[axum::async_trait]
impl FromRequestParts<Shared> for Admin {
    type Rejection = Error;
    async fn from_request_parts(parts: &mut Parts, app: &Shared) -> Result<Self, Error> {
        let Signed(user, _) = Signed::from_request_parts(parts, app).await?;
        if !user.is_admin {
            return Err(Error(StatusCode::FORBIDDEN, "Admins only.".into()));
        }
        Ok(Admin(user))
    }
}

/// The browser's address, for rate limits and the session list.
pub struct Client {
    ip: String,
    agent: String,
}

#[axum::async_trait]
impl FromRequestParts<Shared> for Client {
    type Rejection = Infallible;
    async fn from_request_parts(parts: &mut Parts, app: &Shared) -> Result<Self, Infallible> {
        let header = |name: &str| parts.headers.get(name).and_then(|v| v.to_str().ok());
        // Behind the proxy, the connection comes from the proxy itself; it
        // appends the real address last.
        let forwarded = app
            .behind_proxy
            .then(|| header("x-forwarded-for")?.rsplit(',').next().map(|ip| ip.trim().to_string()))
            .flatten();
        let ip = forwarded.unwrap_or_else(|| {
            parts
                .extensions
                .get::<ConnectInfo<SocketAddr>>()
                .map_or_else(String::new, |c| c.0.ip().to_string())
        });
        Ok(Client { ip, agent: header("user-agent").unwrap_or_default().to_string() })
    }
}

fn session_cookie(app: &App, token: &str, seconds: i64) -> HeaderValue {
    let secure = if app.secure_cookie { "; Secure" } else { "" };
    HeaderValue::from_str(&format!(
        "{COOKIE}={token}; Path=/; HttpOnly; SameSite=Strict; Max-Age={seconds}{secure}"
    ))
    .expect("tokens are plain text")
}

fn signed_in(app: &App, user: &User, client: &Client) -> Result<Response, Error> {
    let token = app.users.start_session(user.id, &client.ip, &client.agent)?;
    let mut response = Json(json!({ "user": user })).into_response();
    response.headers_mut().insert(header::SET_COOKIE, session_cookie(app, &token, SESSION_DAYS * 86400));
    Ok(response)
}

async fn status(State(app): State<Shared>) -> Json<Value> {
    Json(json!({
        "setupNeeded": app.users.count() == 0,
        "signupOpen": app.users.signup_open(),
        "minPassword": MIN_PASSWORD,
    }))
}

#[derive(Deserialize)]
struct Setup {
    code: String,
    username: String,
    password: String,
}

async fn setup(State(app): State<Shared>, client: Client, Json(body): Json<Setup>) -> Result<Response, Error> {
    let keys = vec![format!("ip:{}", client.ip)];
    wait_check(&app, &keys)?;
    let mut code = app.setup_code.lock().await;
    if app.users.count() != 0 || code.as_deref() != Some(body.code.trim()) {
        app.limiter.failed(&keys);
        log_bad_sign_in("failed", &client);
        return Err(denied("That setup code isn't right. It's printed in the server's log."));
    }
    let user = app.users.create(&body.username, &body.password, true)?;
    *code = None;
    signed_in(&app, &user, &client)
}

#[derive(Deserialize)]
struct Signup {
    username: String,
    password: String,
    invite: Option<String>,
}

async fn signup(State(app): State<Shared>, client: Client, Json(body): Json<Signup>) -> Result<Response, Error> {
    let keys = vec![format!("signup:{}", client.ip)];
    // Counted before the work, so requests sent together can't all get past.
    if let Err(refused) = too_soon(app.limiter.attempt(&keys)) {
        log_bad_sign_in("refused", &client);
        return Err(refused);
    }
    let open = app.users.signup_open();
    let turn = app.hashing.acquire().await.map_err(|e| e.to_string())?;
    let worker = app.clone();
    let result = tokio::task::spawn_blocking(move || {
        worker.users.sign_up(&body.username, &body.password, body.invite.as_deref())
    })
    .await
    .map_err(|e| e.to_string())?;
    drop(turn);
    // While sign-up is open, successes count too, so accounts can't be churned
    // out. Otherwise each one already used up an invite.
    if !open && result.is_ok() {
        app.limiter.forgive(&keys);
    }
    if result.is_err() {
        log_bad_sign_in("failed", &client);
    }
    signed_in(&app, &result?, &client)
}

fn wait_check(app: &App, keys: &[String]) -> Result<(), Error> {
    too_soon(app.limiter.wait(keys))
}

fn too_soon(wait: Option<u64>) -> Result<(), Error> {
    match wait {
        Some(seconds) => Err(Error(
            StatusCode::TOO_MANY_REQUESTS,
            format!("Too many tries. Wait {seconds} seconds."),
        )),
        None => Ok(()),
    }
}

#[derive(Deserialize)]
struct Credentials {
    username: String,
    password: String,
    code: Option<String>,
}

async fn login(State(app): State<Shared>, client: Client, Json(body): Json<Credentials>) -> Result<Response, Error> {
    let keys = vec![
        format!("ip:{}", client.ip),
        format!("user:{}:{}", client.ip, body.username.to_lowercase()),
    ];
    if let Err(refused) = too_soon(app.limiter.attempt(&keys)) {
        log_bad_sign_in("refused", &client);
        return Err(refused);
    }
    let turn = app.hashing.acquire().await.map_err(|e| e.to_string())?;
    let worker = app.clone();
    let outcome = tokio::task::spawn_blocking(move || {
        worker.users.login(&body.username, &body.password, body.code.as_deref())
    })
    .await
    .map_err(|e| e.to_string())?;
    drop(turn);
    match outcome {
        Login::Ok(user) => {
            app.limiter.succeeded(&keys);
            signed_in(&app, &user, &client)
        }
        Login::NeedsCode => {
            app.limiter.forgive(&keys);
            Ok(Json(json!({ "needsCode": true })).into_response())
        }
        Login::Failed => {
            log_bad_sign_in("failed", &client);
            Err(denied("Wrong username, password or code."))
        }
    }
}

/// fail2ban watches for these lines (deploy/fail2ban), so keep their wording.
/// Only the address: a password typed into the name box mustn't end up here.
fn log_bad_sign_in(what: &str, client: &Client) {
    log::warn!("sign-in {what} from {}", client.ip);
}

async fn logout(State(app): State<Shared>, Signed(_, token): Signed) -> Response {
    app.users.end_session(&token);
    let mut response = Json(json!({ "ok": true })).into_response();
    response.headers_mut().insert(header::SET_COOKIE, session_cookie(&app, "", 0));
    response
}

async fn me(State(app): State<Shared>, Signed(user, _): Signed) -> Json<Value> {
    let used = space::size_of(&space::user_dir(&app.data, user.id));
    Json(json!({ "user": user, "usedBytes": used, "ai": app.ai.is_some() }))
}

async fn ask(
    State(app): State<Shared>,
    Signed(..): Signed,
    Json(question): Json<ai::Question>,
) -> Result<Response, Error> {
    let ai = app.ai.as_ref().ok_or_else(|| Error(StatusCode::NOT_FOUND, "There's no AI on this server.".into()))?;
    ai.answer(question).await.map_err(|(status, message)| Error(status, message))
}

async fn push_key(State(app): State<Shared>, Signed(..): Signed) -> Json<Value> {
    Json(json!({ "key": app.push.public }))
}

#[derive(Deserialize)]
struct Device {
    endpoint: String,
    p256dh: String,
    auth: String,
}

async fn push_subscribe(
    State(app): State<Shared>,
    Signed(user, token): Signed,
    Json(device): Json<Device>,
) -> Reply {
    if device.endpoint.len() > 2000 || !push::allowed_endpoint(&device.endpoint, app.allow_private) {
        return Err("That browser's notification service isn't supported.".to_string().into());
    }
    let subscription =
        Subscription { user_id: user.id, endpoint: device.endpoint, p256dh: device.p256dh, auth: device.auth };
    push::Push::check(&subscription)?;
    app.users.subscribe(&subscription, &token)?;
    done()
}

#[derive(Deserialize)]
struct Endpoint {
    endpoint: String,
}

async fn push_unsubscribe(State(app): State<Shared>, Signed(user, _): Signed, Json(body): Json<Endpoint>) -> Reply {
    app.users.unsubscribe(user.id, &body.endpoint)?;
    done()
}

/// Lets someone check that a notification reaches this device.
async fn push_test(State(app): State<Shared>, Signed(user, _): Signed, Json(body): Json<Endpoint>) -> Reply {
    let devices: Vec<Subscription> = app
        .users
        .subscriptions()?
        .into_iter()
        .filter(|s| s.user_id == user.id && s.endpoint == body.endpoint)
        .collect();
    if devices.is_empty() {
        return Err("Turn notifications on first.".to_string().into());
    }
    let message = json!({ "title": "Blesus", "body": "Notifications are working.", "tag": "test" });
    push::send_all(&app, &devices, &message).await?;
    done()
}

/// For a signed-in user doing something that asks for the password again. A
/// borrowed session mustn't be able to guess it.
pub fn password_again(app: &App, user: &User, password: &str) -> Result<bool, String> {
    let keys = [format!("again:{}", user.id)];
    if let Some(seconds) = app.limiter.attempt(&keys) {
        return Err(format!("Too many tries. Wait {seconds} seconds."));
    }
    let right = app.users.check_password(user.id, password);
    if right {
        app.limiter.succeeded(&keys);
    }
    Ok(right)
}

fn require_password(app: &App, user: &User, password: &str) -> Result<(), Error> {
    // Left empty is a reminder, not a wrong guess.
    if password.is_empty() {
        return Err(Error(StatusCode::BAD_REQUEST, "Enter your password to do that.".into()));
    }
    if password_again(app, user, password)? {
        Ok(())
    } else {
        Err(Error(StatusCode::BAD_REQUEST, "That password isn't right.".into()))
    }
}

#[derive(Deserialize)]
struct PasswordChange {
    current: String,
    new: String,
}

async fn change_password(
    State(app): State<Shared>,
    Signed(user, token): Signed,
    Json(body): Json<PasswordChange>,
) -> Reply {
    require_password(&app, &user, &body.current)?;
    app.users.set_password(user.id, &body.new)?;
    app.users.end_sessions(user.id, Some(&token))?;
    done()
}

#[derive(Deserialize)]
struct Password {
    password: String,
}

async fn totp_setup(State(app): State<Shared>, Signed(user, _): Signed, Json(body): Json<Password>) -> Reply {
    require_password(&app, &user, &body.password)?;
    let secret = app.users.start_totp(user.id)?;
    let url = format!("otpauth://totp/Blesus:{}?secret={secret}&issuer=Blesus", user.username);
    Ok(Json(json!({ "secret": secret, "url": url })))
}

#[derive(Deserialize)]
struct Code {
    code: String,
}

async fn totp_confirm(State(app): State<Shared>, Signed(user, _): Signed, Json(body): Json<Code>) -> Reply {
    if !app.users.confirm_totp(user.id, &body.code) {
        return Err("That code isn't right. Try the newest one.".to_string().into());
    }
    done()
}

async fn totp_disable(State(app): State<Shared>, Signed(user, _): Signed, Json(body): Json<Password>) -> Reply {
    require_password(&app, &user, &body.password)?;
    app.users.disable_totp(user.id)?;
    done()
}

async fn sessions(State(app): State<Shared>, Signed(user, token): Signed) -> Reply {
    Ok(Json(json!(app.users.sessions(user.id, &token)?)))
}

async fn end_other_sessions(State(app): State<Shared>, Signed(user, token): Signed) -> Reply {
    app.users.end_sessions(user.id, Some(&token))?;
    done()
}

async fn run(
    State(app): State<Shared>,
    Signed(user, _): Signed,
    Path(command): Path<String>,
    Json(args): Json<Value>,
) -> Result<Json<Value>, Error> {
    let space = app.space(&user).await?;
    Ok(Json(invoke::invoke(&app, &user, &space, &command, args).await?))
}

/// Stops the mail server connections once a user's last tab has closed.
struct Listening(Arc<Space>, Arc<Notify>);

impl Drop for Listening {
    fn drop(&mut self) {
        let (space, wake) = (self.0.clone(), self.1.clone());
        tokio::spawn(async move {
            // This tab's receiver is still counted while it is being dropped.
            tokio::time::sleep(std::time::Duration::from_secs(5)).await;
            if space.events.receiver_count() == 0 {
                space.idle.stop_all().await;
                // The sync goes back to watching the inboxes.
                wake.notify_one();
            }
        });
    }
}

async fn events(
    State(app): State<Shared>,
    Signed(user, _): Signed,
) -> Result<Sse<impl Stream<Item = Result<Event, Infallible>>>, Error> {
    let space = app.space(&user).await?;
    let receiver = space.events.subscribe();
    let guard = Listening(space, app.wake.clone());
    let stream = BroadcastStream::new(receiver)
        // The space was closed; the browser reconnects to the new one.
        .take_while(|message| futures::future::ready(!matches!(message, Ok((name, _)) if name == CLOSED)))
        .filter_map(move |message| {
            let _ = &guard;
            let event = message.ok().and_then(|(name, payload)| {
                Event::default().json_data(json!({ "event": name, "payload": payload })).ok()
            });
            futures::future::ready(event.map(Ok))
        });
    Ok(Sse::new(stream).keep_alive(KeepAlive::default()))
}

async fn upload(
    State(app): State<Shared>,
    Signed(user, _): Signed,
    Path(name): Path<String>,
    body: Bytes,
) -> Reply {
    let space = app.space(&user).await?;
    log::info!("user {}: received a {} byte file", user.id, body.len());
    let path = space.upload_path(&format!("upload:/{name}"))?;
    space.has_room(body.len() as u64)?;
    if let Some(parent) = path.parent() {
        tokio::fs::create_dir_all(parent).await.map_err(|e| e.to_string())?;
    }
    tokio::fs::write(path, body).await.map_err(|e| e.to_string())?;
    done()
}

async fn download(
    State(app): State<Shared>,
    Signed(user, _): Signed,
    Path(name): Path<String>,
) -> Result<Response, Error> {
    let space = app.space(&user).await?;
    let path = space.upload_path(&format!("upload:/{name}"))?;
    let bytes = tokio::fs::read(path)
        .await
        .map_err(|_| Error(StatusCode::NOT_FOUND, "No such file.".into()))?;
    Ok((
        [
            (header::CONTENT_TYPE, "application/octet-stream"),
            (header::CONTENT_DISPOSITION, "attachment"),
        ],
        bytes,
    )
        .into_response())
}

// ── Administration ──────────────────────────────────────────────────────────

async fn admin_users(State(app): State<Shared>, _: Admin) -> Reply {
    let users: Vec<Value> = app
        .users
        .list()?
        .into_iter()
        .map(|user| {
            let used = space::size_of(&space::user_dir(&app.data, user.id));
            json!({ "user": user, "usedBytes": used })
        })
        .collect();
    Ok(Json(Value::Array(users)))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct NewUser {
    username: String,
    password: String,
    #[serde(default)]
    is_admin: bool,
    #[serde(default)]
    admin_password: String,
}

async fn admin_create(State(app): State<Shared>, Admin(admin): Admin, Json(body): Json<NewUser>) -> Reply {
    require_password(&app, &admin, &body.admin_password)?;
    Ok(Json(json!(app.users.create(&body.username, &body.password, body.is_admin)?)))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct UserChange {
    is_admin: Option<bool>,
    disabled: Option<bool>,
    password: Option<String>,
    quota_mb: Option<i64>,
    reset_totp: Option<bool>,
    sign_out: Option<bool>,
    /// The admin's own, for changes to who can get in and how much they can store.
    admin_password: Option<String>,
}

async fn admin_change(
    State(app): State<Shared>,
    Admin(admin): Admin,
    Path(id): Path<i64>,
    Json(change): Json<UserChange>,
) -> Reply {
    if app.users.get(id).is_none() {
        return Err("No such user.".to_string().into());
    }
    // Everything but signing someone out asks again who's asking.
    if change.password.is_some()
        || change.reset_totp == Some(true)
        || change.is_admin.is_some()
        || change.disabled.is_some()
        || change.quota_mb.is_some()
    {
        require_password(&app, &admin, change.admin_password.as_deref().unwrap_or_default())?;
    }
    if let Some(is_admin) = change.is_admin {
        app.users.set_admin(id, is_admin)?;
    }
    if let Some(disabled) = change.disabled {
        app.users.set_disabled(id, disabled)?;
    }
    if let Some(password) = change.password {
        app.users.set_password(id, &password)?;
        app.users.end_sessions(id, None)?;
    }
    if let Some(quota) = change.quota_mb {
        app.users.set_quota(id, quota)?;
    }
    if change.reset_totp == Some(true) {
        app.users.disable_totp(id)?;
    }
    if change.sign_out == Some(true) {
        app.users.end_sessions(id, None)?;
    }
    // Reopened on next use, with the new limits.
    if change.disabled.is_some() || change.quota_mb.is_some() {
        app.close_space(id).await;
    }
    done()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Confirm {
    #[serde(default)]
    admin_password: String,
}

async fn admin_delete(
    State(app): State<Shared>,
    Admin(admin): Admin,
    Path(id): Path<i64>,
    Json(body): Json<Confirm>,
) -> Reply {
    if id == admin.id {
        return Err("You can't delete yourself.".to_string().into());
    }
    require_password(&app, &admin, &body.admin_password)?;
    app.users.delete(id)?;
    app.close_space(id).await;
    let dir: &FsPath = &space::user_dir(&app.data, id);
    if dir.exists() {
        tokio::fs::remove_dir_all(dir).await.map_err(|e| e.to_string())?;
    }
    done()
}

async fn admin_settings(State(app): State<Shared>, _: Admin) -> Json<Value> {
    Json(json!({ "signupOpen": app.users.signup_open(), "defaultQuotaMb": app.users.default_quota() }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Settings {
    signup_open: Option<bool>,
    default_quota_mb: Option<i64>,
    #[serde(default)]
    admin_password: String,
}

async fn admin_set_settings(State(app): State<Shared>, Admin(admin): Admin, Json(body): Json<Settings>) -> Reply {
    // Closing sign-up needs no password; letting more in or changing quotas does.
    if body.signup_open == Some(true) || body.default_quota_mb.is_some() {
        require_password(&app, &admin, &body.admin_password)?;
    }
    if let Some(open) = body.signup_open {
        app.users.set_signup_open(open)?;
    }
    if let Some(mb) = body.default_quota_mb {
        app.users.set_default_quota(mb)?;
    }
    done()
}

async fn admin_invites(State(app): State<Shared>, _: Admin) -> Reply {
    Ok(Json(json!(app.users.invites()?)))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct NewInvite {
    #[serde(default)]
    note: String,
    days: i64,
    #[serde(default)]
    admin_password: String,
}

async fn admin_invite(State(app): State<Shared>, Admin(admin): Admin, Json(body): Json<NewInvite>) -> Reply {
    require_password(&app, &admin, &body.admin_password)?;
    Ok(Json(json!({ "code": app.users.create_invite(&body.note, body.days)? })))
}

async fn admin_delete_invite(State(app): State<Shared>, _: Admin, Path(id): Path<String>) -> Reply {
    app.users.delete_invite(&id)?;
    done()
}

async fn admin_stats(State(app): State<Shared>, _: Admin) -> Json<Value> {
    Json(json!({
        "version": env!("CARGO_PKG_VERSION"),
        "uptimeSeconds": app.started.elapsed().as_secs(),
        "dataBytes": space::size_of(&app.data),
        "users": app.users.count(),
    }))
}

// ── Protection for every response ──────────────────────────────────────────

/// Changes must come from our own pages: other sites can't add this header
/// without the browser asking first, which is never allowed.
async fn same_origin(request: Request, next: Next) -> Response {
    let reads = matches!(*request.method(), Method::GET | Method::HEAD);
    if !reads && !request.headers().contains_key("x-blesus") {
        return Error(StatusCode::FORBIDDEN, "Request refused.".into()).into_response();
    }
    next.run(request).await
}

async fn security_headers(request: Request, next: Next) -> Response {
    let path = request.uri().path().to_string();
    let api = path.starts_with("/api/");
    let mut response = next.run(request).await;
    // Their names change when they do, so a device need only fetch them once.
    let fixed = path.starts_with("/assets/") && response.status() == StatusCode::OK;
    let headers = response.headers_mut();
    if fixed {
        headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("public, max-age=31536000, immutable"));
    }
    let mut set = |name: &'static str, value: &'static str| {
        headers.insert(name, HeaderValue::from_static(value));
    };
    // The delivery network is only for the text reader's engine and languages:
    // anyone can publish to the rest of it.
    set(
        "content-security-policy",
        "default-src 'self'; script-src 'self' blob: 'wasm-unsafe-eval' \
         https://cdn.jsdelivr.net/npm/tesseract.js-core@v7.0.0/; \
         worker-src 'self' blob:; style-src 'self' 'unsafe-inline'; \
         connect-src 'self' data: blob: https://cdn.jsdelivr.net/npm/tesseract.js-core@v7.0.0/ \
         https://cdn.jsdelivr.net/npm/@tesseract.js-data/; img-src 'self' data: blob: https: http:; \
         media-src 'self' blob:; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
    );
    // Browsers ignore this over plain http.
    set("strict-transport-security", "max-age=31536000");
    set("x-content-type-options", "nosniff");
    set("referrer-policy", "no-referrer");
    set("x-frame-options", "DENY");
    if api {
        set("cache-control", "no-store");
    } else if !fixed {
        // The page names the current scripts, so an old copy means an old app.
        set("cache-control", "no-cache");
    }
    response
}

pub fn router(app: Shared, web: &FsPath) -> Router {
    let api = Router::new()
        .route("/status", get(status))
        .route("/setup", post(setup))
        .route("/signup", post(signup))
        .route("/login", post(login))
        .route("/logout", post(logout))
        .route("/me", get(me))
        .route("/me/password", post(change_password))
        .route("/me/totp/setup", post(totp_setup))
        .route("/me/totp/confirm", post(totp_confirm))
        .route("/me/totp/disable", post(totp_disable))
        .route("/me/sessions", get(sessions))
        .route("/me/sessions/end-others", post(end_other_sessions))
        .route("/ai/ask", post(ask).layer(DefaultBodyLimit::max(QUESTION_LIMIT)))
        .route("/push/key", get(push_key))
        .route("/push/subscribe", post(push_subscribe))
        .route("/push/unsubscribe", post(push_unsubscribe))
        .route("/push/test", post(push_test))
        // These two ask who is signing in before they read anything.
        .route("/invoke/:command", post(run).layer(DefaultBodyLimit::max(BODY_LIMIT)))
        .route("/events", get(events))
        .route("/files/*name", put(upload).get(download).layer(DefaultBodyLimit::max(BODY_LIMIT)))
        .route("/admin/users", get(admin_users).post(admin_create))
        .route("/admin/users/:id", post(admin_change).delete(admin_delete))
        .route("/admin/settings", get(admin_settings).post(admin_set_settings))
        .route("/admin/invites", get(admin_invites).post(admin_invite))
        .route("/admin/invites/:id", delete(admin_delete_invite))
        .route("/admin/stats", get(admin_stats))
        .fallback(|| async { Error(StatusCode::NOT_FOUND, "Not found.".into()) })
        .layer(middleware::from_fn(same_origin))
        .layer(DefaultBodyLimit::max(SMALL_BODY_LIMIT))
        .with_state(app);
    Router::new()
        .nest("/api", api)
        .fallback_service(
            ServeDir::new(web)
                .append_index_html_on_directories(false)
                .fallback(ServeFile::new(web.join("web.html"))),
        )
        .layer(middleware::from_fn(security_headers))
}
