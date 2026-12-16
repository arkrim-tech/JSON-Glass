//! JSON Glass core: syntax checking, lossless formatting, JSON Schema and JSON-LD validation.
//!
//! This crate has no UI and performs no network access. The desktop host in `src-tauri`
//! is a thin layer of commands over it, and other programs can use it directly.

pub mod analysis;
pub mod cache;
pub mod cst;
pub mod format;
pub mod glob;
pub mod jsonld;
pub mod problem;
pub mod schema;
pub mod terms;
pub mod uri;
pub mod vault;
pub mod vocabulary;
