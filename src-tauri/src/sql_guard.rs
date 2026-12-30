//! The SQL plugin opens whatever database file the webview names, and has no
//! setting to limit that. This wraps it so only Blesus's own can be opened.

use serde_json::Value;
use tauri::ipc::{Invoke, InvokeBody};
use tauri::plugin::Plugin;
use tauri::webview::PageLoadPayload;
use tauri::{AppHandle, RunEvent, Runtime, Url, Webview, Window};

pub struct OnlyDatabase<P> {
    pub plugin: P,
    pub url: String,
}

fn may_run(command: &str, payload: &InvokeBody, url: &str) -> bool {
    if command != "load" {
        return true;
    }
    matches!(payload, InvokeBody::Json(body) if body.get("db").and_then(Value::as_str) == Some(url))
}

impl<R: Runtime, P: Plugin<R>> Plugin<R> for OnlyDatabase<P> {
    fn name(&self) -> &'static str {
        self.plugin.name()
    }

    fn initialize(&mut self, app: &AppHandle<R>, config: Value) -> Result<(), Box<dyn std::error::Error>> {
        self.plugin.initialize(app, config)
    }

    fn initialization_script(&self) -> Option<String> {
        self.plugin.initialization_script()
    }

    fn window_created(&mut self, window: Window<R>) {
        self.plugin.window_created(window)
    }

    fn webview_created(&mut self, webview: Webview<R>) {
        self.plugin.webview_created(webview)
    }

    fn on_navigation(&mut self, webview: &Webview<R>, url: &Url) -> bool {
        self.plugin.on_navigation(webview, url)
    }

    fn on_page_load(&mut self, webview: &Webview<R>, payload: &PageLoadPayload<'_>) {
        self.plugin.on_page_load(webview, payload)
    }

    fn on_event(&mut self, app: &AppHandle<R>, event: &RunEvent) {
        self.plugin.on_event(app, event)
    }

    fn extend_api(&mut self, invoke: Invoke<R>) -> bool {
        if may_run(invoke.message.command(), invoke.message.payload(), &self.url) {
            return self.plugin.extend_api(invoke);
        }
        invoke.resolver.reject("Only Blesus's own database can be opened");
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn only_the_app_database_can_be_loaded() {
        let own = "sqlite:/data/blesus.db";
        let load = |db: &str| may_run("load", &InvokeBody::Json(json!({ "db": db })), own);
        assert!(load(own));
        assert!(!load("sqlite:/home/me/other.db"));
        assert!(!may_run("load", &InvokeBody::Raw(Vec::new()), own));
    }

    // Set in .cargo/config.toml, so this only holds when built from src-tauri.
    #[tokio::test]
    async fn no_other_database_file_can_be_attached_or_written() {
        use sqlx::Connection;
        let mut db = sqlx::SqliteConnection::connect("sqlite::memory:").await.unwrap();
        for sql in ["ATTACH DATABASE ':memory:' AS other", "VACUUM INTO 'copy.db'"] {
            assert!(sqlx::query(sql).execute(&mut db).await.is_err(), "{sql}");
        }
    }
}
