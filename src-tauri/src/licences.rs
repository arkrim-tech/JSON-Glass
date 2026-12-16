//! The licence texts shown under _About_, then _Licences_.
//!
//! They are compiled into the binary, so every build carries them, and the installers also
//! place them beside the application (`bundle.resources` in `tauri.conf.json`).

use serde::Serialize;

/// One licence document.
#[derive(Debug, Clone, Copy, Serialize)]
pub struct Licence {
    /// The name shown in the dialog's list.
    title: &'static str,
    /// The file it comes from, relative to the repository root.
    file: &'static str,
    /// The full text.
    text: &'static str,
}

/// Every licence document, in display order.
const LICENCES: [Licence; 5] = [
    Licence { title: "JSON Glass (MIT)", file: "LICENSE", text: include_str!("../../LICENSE") },
    Licence { title: "Third-party notices", file: "NOTICE.md", text: include_str!("../../NOTICE.md") },
    Licence {
        title: "Rust dependencies",
        file: "LICENSES/rust-dependencies.txt",
        text: include_str!("../../LICENSES/rust-dependencies.txt"),
    },
    Licence {
        title: "W3C Software and Document License",
        file: "LICENSES/W3C-2023.txt",
        text: include_str!("../../LICENSES/W3C-2023.txt"),
    },
    Licence {
        title: "Microsoft WebView2 loader",
        file: "LICENSES/Microsoft-WebView2.txt",
        text: include_str!("../../LICENSES/Microsoft-WebView2.txt"),
    },
];

/// Returns the licence documents for the Licences dialog.
#[tauri::command]
pub fn licences() -> &'static [Licence] {
    &LICENCES
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeSet;
    use std::path::Path;

    use super::*;

    /// The files shown in the application.
    fn shown() -> BTreeSet<String> {
        licences().iter().map(|licence| licence.file.to_owned()).collect()
    }

    #[test]
    fn every_licence_file_is_shown() {
        let folder = Path::new(env!("CARGO_MANIFEST_DIR")).join("../LICENSES");
        for entry in std::fs::read_dir(folder).unwrap() {
            let file = format!("LICENSES/{}", entry.unwrap().file_name().to_string_lossy());
            assert!(shown().contains(&file), "{file} is missing from LICENCES");
        }
        assert!(licences().iter().all(|licence| !licence.text.trim().is_empty()));
    }

    #[test]
    fn the_installers_package_every_licence_shown() {
        let config: serde_json::Value = serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        let resources = config["bundle"]["resources"].as_object().unwrap();
        let packaged: BTreeSet<String> = resources
            .iter()
            .map(|(source, target)| {
                assert_eq!(source.strip_prefix("../"), target.as_str(), "keep NOTICE.md's links working");
                target.as_str().unwrap().to_owned()
            })
            .collect();
        assert_eq!(packaged, shown());
    }
}
