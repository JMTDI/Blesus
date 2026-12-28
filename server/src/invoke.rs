//! The commands the screens call, doing what the desktop app's commands do.

use std::sync::Arc;

use blesus_core::imap::types::{FlagMode, ImapConfig};
use blesus_core::imap::{self};
use blesus_core::secrets::{self, Use};
use blesus_core::smtp::types::{OutgoingMessage, SaveToSent, SmtpConfig, SmtpSecurity};
use blesus_core::smtp::{lettre_transport, resend};
use blesus_core::{backup, cache, carddav, sieve, unsubscribe};
use serde::de::DeserializeOwned;
use serde::Serialize;
use serde_json::{json, Value};

use crate::net::require_public;
use crate::space::Space;
use crate::users::User;
use crate::{sync, App};

type Reply = Result<Value, String>;

fn arg<T: DeserializeOwned>(args: &Value, name: &str) -> Result<T, String> {
    serde_json::from_value(args.get(name).cloned().unwrap_or(Value::Null))
        .map_err(|e| format!("invalid args `{name}` for command: {e}"))
}

fn reply<T: Serialize>(result: blesus_core::Result<T>) -> Reply {
    let value = result.map_err(|e| e.to_string())?;
    serde_json::to_value(value).map_err(|e| e.to_string())
}

struct Call<'a> {
    app: &'a App,
    space: &'a Arc<Space>,
    args: Value,
}

impl Call<'_> {
    fn arg<T: DeserializeOwned>(&self, name: &str) -> Result<T, String> {
        arg(&self.args, name)
    }

    /// Swaps a reference to a saved password for the password, if it was saved
    /// for this server. The shared mail code only ever gets real ones.
    fn unlock(&self, password: &mut String, to: Use) -> Result<(), String> {
        *password = secrets::reveal_with(&self.space.secrets, password, &to).map_err(|e| e.to_string())?;
        Ok(())
    }

    async fn reach(&self, host: &str) -> Result<(), String> {
        require_public(host, self.app.allow_private).await
    }

    async fn check_imap(&self, mut config: ImapConfig) -> Result<ImapConfig, String> {
        self.reach(&config.host).await?;
        let to = Use::imap(&config.host);
        self.unlock(&mut config.password, to)?;
        Ok(config)
    }

    async fn imap(&self) -> Result<ImapConfig, String> {
        self.check_imap(self.arg("config")?).await
    }

    async fn smtp(&self) -> Result<SmtpConfig, String> {
        let mut config: SmtpConfig = self.arg("config")?;
        if matches!(config.security, SmtpSecurity::None) {
            return Err("config: choose SSL or STARTTLS; this server won't send unencrypted".into());
        }
        self.reach(&config.host).await?;
        let to = Use::smtp(&config.host);
        self.unlock(&mut config.password, to)?;
        Ok(config)
    }

    async fn save_to_sent(&self) -> Result<Option<SaveToSent>, String> {
        let Some(mut save): Option<SaveToSent> = self.arg("saveToSent")? else {
            return Ok(None);
        };
        save.imap = self.check_imap(save.imap).await?;
        Ok(Some(save))
    }

    /// The message, with its attachments pointed at the user's uploads.
    fn message(&self) -> Result<OutgoingMessage, String> {
        let mut message: OutgoingMessage = self.arg("message")?;
        for attachment in &mut message.attachments {
            attachment.path = self.space.upload_path(&attachment.path)?.to_string_lossy().into_owned();
        }
        Ok(message)
    }

    fn api_key(&self) -> Result<String, String> {
        let mut key: String = self.arg("apiKey")?;
        self.unlock(&mut key, Use::resend())?;
        Ok(key)
    }
}

pub async fn invoke(app: &App, user: &User, space: &Arc<Space>, command: &str, args: Value) -> Reply {
    let call = Call { app, space, args };
    match command {
        "ping" => Ok(json!("pong")),
        "get_database_url" => Ok(json!("sqlite:server")),
        "plugin:sql|load" => Ok(json!("sqlite:server")),
        "plugin:sql|select" => {
            let (query, values): (String, Option<Vec<Value>>) = (call.arg("query")?, call.arg("values")?);
            space.select(query, values.unwrap_or_default()).await.map(Value::Array)
        }
        "plugin:sql|execute" => {
            let (query, values): (String, Option<Vec<Value>>) = (call.arg("query")?, call.arg("values")?);
            space
                .sql(move |db| db.execute(&query, &values.unwrap_or_default()))
                .await
                .map(|(changed, id)| json!([changed, id]))
        }

        "secrets_save" => {
            let value: String = call.arg("value")?;
            if value.len() > 4096 {
                return Err("config: that password is too long".into());
            }
            space.has_room(0)?;
            reply(secrets::save_with(
                &space.secrets,
                &call.arg::<String>("key")?,
                &value,
                call.arg::<Option<String>>("host")?.as_deref(),
            ))
        }
        "secrets_exists" => {
            let key: String = call.arg("key")?;
            secrets::check_key(&key).map_err(|e| e.to_string())?;
            reply(blesus_core::secrets::Backend::load(&space.secrets, &key).map(|v| v.is_some()))
        }
        "secrets_delete" => reply(secrets::delete_with(&space.secrets, &call.arg::<String>("key")?)),

        "imap_test_connection" => reply(imap::client::test_connection(&call.imap().await?).await),
        // ManageSieve signs in to the mail server the way IMAP does.
        "sieve_list" => reply(sieve::list(&call.imap().await?).await),
        "sieve_get" => reply(sieve::get(&call.imap().await?, &call.arg::<String>("name")?).await),
        "sieve_put" => {
            let name: String = call.arg("name")?;
            let saved = sieve::put(&call.imap().await?, &name, &call.arg::<String>("script")?).await;
            // Which name a provider refused can't be seen any other way.
            if let Some(e) = saved.as_ref().err().filter(|e| e.to_string().contains("script name")) {
                log::warn!("{e}: {name:?}");
            }
            reply(saved)
        }
        "sieve_activate" => {
            reply(sieve::activate(&call.imap().await?, call.arg::<Option<String>>("name")?.as_deref()).await)
        }
        "sieve_delete" => reply(sieve::delete(&call.imap().await?, &call.arg::<String>("name")?).await),
        "imap_list_folders" => reply(imap::client::list_folders(&call.imap().await?).await),
        "imap_folder_status" => {
            reply(imap::client::folder_status(&call.imap().await?, &call.arg::<String>("folder")?).await)
        }
        "imap_folder_status_batch" => reply(
            imap::client::folder_status_batch(&call.imap().await?, &call.arg::<Vec<String>>("folders")?).await,
        ),
        "imap_fetch_flags" => {
            // Too big for a JavaScript number, so it travels as text.
            let since = call.arg::<Option<String>>("since")?.and_then(|since| since.parse().ok());
            reply(imap::client::fetch_flags(&call.imap().await?, &call.arg::<String>("folder")?, since).await)
        }
        "imap_fetch_since" => reply(
            imap::client::fetch_since(
                &call.imap().await?,
                &call.arg::<String>("folder")?,
                call.arg("from")?,
                call.arg("limit")?,
            )
            .await,
        ),
        "imap_fetch_messages" => reply(
            imap::client::fetch_messages(
                &call.imap().await?,
                &call.arg::<String>("folder")?,
                call.arg("limit")?,
                call.arg::<Option<u32>>("offset")?.unwrap_or(0),
            )
            .await,
        ),
        "imap_fetch_unread" => reply(
            imap::client::fetch_unread(&call.imap().await?, &call.arg::<String>("folder")?, call.arg("limit")?).await,
        ),
        "imap_threading_headers" => reply(
            imap::client::threading_headers(&call.imap().await?, &call.arg::<String>("folder")?, call.arg("uid")?)
                .await,
        ),
        "imap_fetch_message_body" => reply(
            imap::client::fetch_message_body(&call.imap().await?, &call.arg::<String>("folder")?, call.arg("uid")?)
                .await,
        ),
        "imap_fetch_bodies_ahead" => reply(
            imap::client::fetch_bodies_ahead(
                &call.imap().await?,
                &call.arg::<String>("folder")?,
                &call.arg::<Vec<u32>>("uids")?,
                call.arg("maxBytes")?,
            )
            .await,
        ),
        "imap_fetch_message_bodies_batch" => reply(
            imap::client::fetch_message_bodies_batch(
                &call.imap().await?,
                &call.arg::<String>("folder")?,
                &call.arg::<Vec<u32>>("uids")?,
            )
            .await,
        ),
        "imap_expunge_uids" => reply(
            imap::client::expunge_uids(
                &call.imap().await?,
                &call.arg::<String>("folder")?,
                &call.arg::<Vec<u32>>("uids")?,
                call.arg("uidValidity")?,
            )
            .await,
        ),
        "imap_save_attachment" => {
            let destination = space.upload_path(&call.arg::<String>("destPath")?)?;
            space.has_room(0)?;
            if let Some(parent) = destination.parent() {
                tokio::fs::create_dir_all(parent).await.map_err(|e| e.to_string())?;
            }
            let saved = imap::client::save_attachment(
                &call.imap().await?,
                &call.arg::<String>("folder")?,
                call.arg("uid")?,
                call.arg("index")?,
                &destination.to_string_lossy(),
            )
            .await;
            // How big it is is only known once it's here.
            if let Err(full) = space.has_room(0) {
                let _ = tokio::fs::remove_file(&destination).await;
                return Err(full);
            }
            reply(saved)
        }
        "imap_load_attachment_b64" => reply(
            imap::client::load_attachment_b64(
                &call.imap().await?,
                &call.arg::<String>("folder")?,
                call.arg("uid")?,
                call.arg("index")?,
            )
            .await,
        ),
        "imap_create_folder" => {
            reply(imap::client::create_folder(&call.imap().await?, &call.arg::<String>("name")?).await)
        }
        "imap_rename_folder" => reply(
            imap::client::rename_folder(&call.imap().await?, &call.arg::<String>("from")?, &call.arg::<String>("to")?)
                .await,
        ),
        "imap_delete_folder" => {
            reply(imap::client::delete_folder(&call.imap().await?, &call.arg::<String>("path")?).await)
        }
        "imap_set_flags_multi" => reply(
            imap::client::set_flags_multi(
                &call.imap().await?,
                &call.arg::<String>("folder")?,
                &call.arg::<Vec<u32>>("uids")?,
                &call.arg::<Vec<String>>("flags")?,
                call.arg::<FlagMode>("mode")?,
                call.arg("uidValidity")?,
            )
            .await,
        ),
        "imap_fetch_all_uids" => {
            reply(imap::client::fetch_all_uids(&call.imap().await?, &call.arg::<String>("folder")?).await)
        }
        "imap_search_by_subject" => reply(
            imap::client::search_by_subject(
                &call.imap().await?,
                &call.arg::<String>("folder")?,
                &call.arg::<String>("subject")?,
            )
            .await,
        ),
        "imap_move_uids" => reply(
            imap::client::move_uids(
                &call.imap().await?,
                &call.arg::<String>("folder")?,
                &call.arg::<String>("destFolder")?,
                &call.arg::<Vec<u32>>("uids")?,
                call.arg("uidValidity")?,
            )
            .await,
        ),
        "imap_idle_start" => {
            let changed = sync::on_change(space, app.wake.clone());
            let (account, folder) = (call.arg("accountId")?, call.arg("folder")?);
            space.idle.clone().start(changed, account, call.imap().await?, folder).await;
            Ok(Value::Null)
        }
        "imap_idle_stop" => {
            let account: i64 = call.arg("accountId")?;
            let folder: String = call.arg("folder")?;
            space.idle.stop(&format!("{account}:{folder}")).await;
            Ok(Value::Null)
        }

        "outbox_kick" => {
            app.outbox.notify_one();
            Ok(Value::Null)
        }
        "smtp_test_connection" => reply(lettre_transport::test_connection(&call.smtp().await?).await),
        "smtp_send" => {
            let message = call.message()?;
            let config = call.smtp().await?;
            reply(lettre_transport::send(&config, &message, call.save_to_sent().await?.as_ref()).await)
        }
        "resend_send" => {
            let message = call.message()?;
            let key = call.api_key()?;
            reply(resend::send(&key, &message, call.save_to_sent().await?.as_ref()).await)
        }
        "resend_send_template" => reply(
            resend::send_template(
                &call.api_key()?,
                &call.arg::<String>("templateId")?,
                &call.arg::<String>("from")?,
                &call.arg::<Vec<String>>("to")?,
                &call.arg::<Value>("variables")?,
            )
            .await,
        ),
        "resend_list_templates" => reply(resend::list_templates(&call.api_key()?).await),

        "carddav_request" => {
            let mut request: carddav::Request = call.arg("request")?;
            let url = reqwest::Url::parse(&request.url).map_err(|_| "config: not a web address")?;
            call.reach(url.host_str().ok_or("config: not a web address")?).await?;
            let origin = blesus_core::db::known_hosts::origin(&request.url).ok_or("config: not a web address")?;
            call.unlock(&mut request.password, Use::carddav(&origin))?;
            reply(carddav::send(request).await)
        }
        "unsubscribe_one_click" => {
            let link: String = call.arg("url")?;
            let url = reqwest::Url::parse(&link).map_err(|_| "config: not a web address")?;
            call.reach(url.host_str().ok_or("config: not a web address")?).await?;
            reply(unsubscribe::one_click(&link).await)
        }

        "get_attachment_cache_dir" => Ok(json!("cache:")),
        "attachment_cache_read" => {
            reply(cache::read(&space.cache_dir(), &call.arg::<String>("fileName")?).await)
        }
        "attachment_cache_write" => {
            let data: String = call.arg("b64")?;
            space.has_room(data.len() as u64 * 3 / 4)?;
            reply(cache::write(&space.cache_dir(), &call.arg::<String>("fileName")?, &data).await)
        }
        "attachment_cache_delete" => {
            reply(cache::delete(&space.cache_dir(), &call.arg::<String>("fileName")?).await)
        }

        "backup_seal" => {
            let password: String = call.arg("password")?;
            let plaintext: String = call.arg("plaintext")?;
            let mut bundle: Value = serde_json::from_str(&plaintext).map_err(|e| e.to_string())?;
            if secrets::has_reference(&bundle) {
                // There's no system dialog here, so the account password stands
                // in for "yes, put my mail passwords in this file".
                let confirm: Option<String> = call.arg("confirm")?;
                let confirmed = match confirm {
                    Some(password) => crate::web::password_again(app, user, &password)?,
                    None => false,
                };
                if !confirmed {
                    return Err("confirm-password".into());
                }
                secrets::fill_with(&space.secrets, &mut bundle).map_err(|e| e.to_string())?;
            }
            backup::seal(&password, &bundle.to_string()).map(Value::String)
        }
        "backup_unseal" => backup::unseal(&call.arg::<String>("password")?, &call.arg::<String>("blob")?)
            .map(Value::String),
        "backup_write_file" => {
            let path = space.upload_path(&call.arg::<String>("path")?)?;
            let contents: String = call.arg("contents")?;
            space.has_room(contents.len() as u64)?;
            std::fs::write(path, contents).map_err(|e| e.to_string())?;
            Ok(Value::Null)
        }
        "backup_read_file" => {
            let path = space.upload_path(&call.arg::<String>("path")?)?;
            std::fs::read_to_string(path).map(Value::String).map_err(|e| e.to_string())
        }

        "log_frontend" => {
            let message: String = call.arg("message")?;
            if call.arg::<String>("level")? == "error" {
                log::warn!("user {}: {}", user.id, message.chars().take(500).collect::<String>());
            }
            Ok(Value::Null)
        }
        "get_logs_dir" => Ok(json!("")),
        "is_tray_available" => Ok(json!(false)),
        "ocr_page" => Err("config: reading text from images isn't available on the server".into()),
        "window_set_unread_badge" | "app_quit" => Ok(Value::Null),
        "notify_mail" => Ok(json!(false)),
        other => Err(format!("unknown command {other}")),
    }
}
