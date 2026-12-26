//! What the desktop app and the server have in common.

pub mod backup;
pub mod cache;
pub mod carddav;
pub mod db;
pub mod error;
pub mod imap;
pub mod net;
pub mod parser;
pub mod secrets;
pub mod sieve;
pub mod smtp;
pub mod unsubscribe;

pub use error::{Error, Result};
