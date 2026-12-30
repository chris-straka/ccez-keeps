use super::{Path, PathBuf, Result, fs, gh};
pub const DESKTOP: &str = "macos";
pub fn apk(tag: &str, out: &Path) -> Result<PathBuf> {
    let file = out.join(format!("Keeps-android-{tag}.apk"));
    fs::copy("bundles/app-release.apk", &file)?;
    Ok(file)
}
pub fn draft(tag: &str) -> Result<()> {
    gh(&[
        "create",
        tag,
        "--draft",
        "--verify-tag",
        "--title",
        &format!("Keeps {tag}"),
        "--generate-notes",
    ])?;
    Ok(())
}
// Match by artifact directory as well as suffix. Both Mac tarballs have the same name.
type Bundle = (
    &'static str,
    &'static str,
    &'static str,
    &'static [&'static str],
);
pub const BUNDLES: &[Bundle] = &[
    (
        "mac/bundle-macos-aarch64",
        ".dmg",
        "Keeps-macos-apple-silicon.dmg",
        &[],
    ),
    (
        "mac/bundle-macos-x86_64",
        ".dmg",
        "Keeps-macos-intel.dmg",
        &[],
    ),
    (
        "mac/bundle-macos-aarch64",
        ".app.tar.gz",
        "Keeps-macos-apple-silicon.app.tar.gz",
        &["darwin-aarch64", "darwin-aarch64-app"],
    ),
    (
        "mac/bundle-macos-x86_64",
        ".app.tar.gz",
        "Keeps-macos-intel.app.tar.gz",
        &["darwin-x86_64", "darwin-x86_64-app"],
    ),
];
