//! Two-stage release writer. Builders never publish and the desktop manifest
//! changes only after the corresponding assets have verified digests.
mod app;
use anyhow::{Context, Result, bail, ensure};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    env, fs, io,
    path::{Path, PathBuf},
    process::Command,
    thread,
    time::Duration,
};

fn gh(args: &[&str]) -> Result<Vec<u8>> {
    let out = Command::new("gh").arg("release").args(args).output()?;
    ensure!(
        out.status.success(),
        "gh release {} failed: {}",
        args[0],
        String::from_utf8_lossy(&out.stderr).trim()
    );
    Ok(out.stdout)
}
fn read(args: &[&str]) -> Result<Vec<u8>> {
    // GitHub can briefly miss an asset immediately after a write.
    for _ in 0..2 {
        if let Ok(bytes) = gh(args) {
            return Ok(bytes);
        }
        thread::sleep(Duration::from_secs(3));
    }
    gh(args)
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Release {
    tag_name: String,
    is_draft: bool,
    is_latest: bool,
    is_prerelease: bool,
}
fn releases() -> Result<Vec<Release>> {
    Ok(serde_json::from_slice(&read(&[
        "list",
        "--limit",
        "100",
        "--json",
        "tagName,isDraft,isLatest,isPrerelease",
    ])?)?)
}
fn version(tag: &str) -> Option<[u64; 3]> {
    let mut parts = tag.strip_prefix('v')?.split('.');
    let mut out = [0; 3];
    for n in &mut out {
        let s = parts.next()?;
        if !s.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        *n = s.parse().ok()?;
    }
    parts.next().is_none().then_some(out)
}
fn digest(path: &Path) -> Result<String> {
    let mut hash = Sha256::new();
    io::copy(&mut fs::File::open(path)?, &mut hash)?;
    Ok(format!("{:x}", hash.finalize()))
}
fn name(path: &Path) -> Result<&str> {
    path.file_name()
        .and_then(|n| n.to_str())
        .context("Missing filename")
}
fn upload(tag: &str, files: &[PathBuf]) -> Result<()> {
    let mut args = vec!["upload", tag];
    let mut expected = vec![];
    for file in files {
        args.push(file.to_str().context("Invalid path")?);
        expected.push((name(file)?, format!("sha256:{}", digest(file)?)));
    }
    args.push("--clobber");
    gh(&args)?;
    for attempt in 0..3 {
        if attempt != 0 {
            thread::sleep(Duration::from_secs(5));
        }
        let Ok(bytes) = gh(&["view", tag, "--json", "assets"]) else {
            continue;
        };
        let view: Value = serde_json::from_slice(&bytes)?;
        let assets = view["assets"].as_array().context("Missing assets")?;
        if expected.iter().all(|(file, hash)| {
            assets
                .iter()
                .any(|a| a["name"] == *file && a["state"] == "uploaded" && a["digest"] == *hash)
        }) {
            println!("Verified {tag} ({} assets)", files.len());
            return Ok(());
        }
    }
    bail!("Could not verify uploads for {tag}")
}
fn download(tag: &str, dir: &Path) -> Result<PathBuf> {
    fs::create_dir_all(dir)?;
    read(&[
        "download",
        tag,
        "--pattern",
        "latest.json",
        "--dir",
        dir.to_str().context("Invalid path")?,
        "--clobber",
    ])?;
    let path = dir.join("latest.json");
    ensure!(path.is_file(), "Missing latest.json");
    Ok(path)
}
fn manifest_tag(path: &Path) -> Result<String> {
    let doc: Value = serde_json::from_slice(&fs::read(path)?)?;
    let tag = format!("v{}", doc["version"].as_str().context("Missing version")?);
    ensure!(version(&tag).is_some(), "Invalid updater version");
    Ok(tag)
}
fn android(tag: &str, out: &Path) -> Result<()> {
    let rows = releases()?;
    let current = rows.iter().find(|r| r.tag_name == tag);
    if current.is_some_and(|r| !r.is_draft) {
        println!("{tag} already published");
        return Ok(());
    }
    let apk = app::apk(tag, out)?;
    let base = name(&apk)?;
    let checksum = out.join(format!("{base}.sha256"));
    fs::write(&checksum, format!("{}  {base}\n", digest(&apk)?))?;
    let mut files = vec![apk, checksum];
    let previous = rows
        .iter()
        .find(|r| r.is_latest)
        .map(|r| r.tag_name.as_str());
    if let Some(old) = previous {
        match download(old, out) {
            Ok(file) => files.push(file),
            Err(err) => println!("::warning::No previous desktop manifest from {old}: {err}"),
        }
    }
    if current.is_none() {
        app::draft(tag)?;
    }
    upload(tag, &files)?;
    let mut edit = vec!["edit", tag, "--draft=false"];
    if let Some(old) = previous.and_then(version) {
        edit.push(if version(tag).unwrap() > old {
            "--latest=true"
        } else {
            "--latest=false"
        });
    }
    gh(&edit)?;
    let view: Value = serde_json::from_slice(&read(&["view", tag, "--json", "isDraft"])?)?;
    ensure!(view["isDraft"] == false, "{tag} is still a draft");
    Ok(())
}
fn exactly_one(dir: &Path, suffix: &str) -> Result<PathBuf> {
    let mut files = vec![];
    for entry in walkdir::WalkDir::new(dir) {
        let e = entry?;
        if e.file_type().is_file() && e.file_name().to_string_lossy().ends_with(suffix) {
            files.push(e.into_path());
        }
    }
    ensure!(
        files.len() == 1,
        "Expected one {suffix} in {}, found {}",
        dir.display(),
        files.len()
    );
    Ok(files.pop().unwrap())
}
fn stage(tag: &str, out: &Path, repo: &str) -> Result<(Vec<PathBuf>, Value)> {
    let mut files = vec![];
    let mut platforms = json!({});
    for &(dir, suffix, filename, keys) in app::BUNDLES {
        let source = exactly_one(Path::new(dir), suffix)?;
        let dest = out.join(filename);
        fs::copy(&source, &dest)?;
        files.push(dest);
        if keys.is_empty() {
            continue;
        }
        let sig = out.join(format!("{filename}.sig"));
        let source_sig = source.with_file_name(format!("{}.sig", name(&source)?));
        ensure!(
            source_sig.symlink_metadata()?.is_file(),
            "Expected a signature file"
        );
        fs::copy(source_sig, &sig)?;
        let text = fs::read_to_string(&sig)?;
        let signature = text.trim();
        ensure!(!signature.is_empty(), "Empty signature for {filename}");
        files.push(sig);
        for key in keys {
            platforms[*key] = json!({"signature":signature,"url":format!("https://github.com/{repo}/releases/download/{tag}/{filename}")});
        }
    }
    Ok((files, platforms))
}
fn desktop(tag: &str, out: &Path) -> Result<()> {
    let view: Value = serde_json::from_slice(&read(&["view", tag, "--json", "assets"])?)?;
    let assets = view["assets"].as_array().context("Missing assets")?;
    let backup = if assets.iter().any(|a| a["name"] == "latest.json") {
        let old = download(tag, &out.join("previous"))?;
        if manifest_tag(&old)? == tag {
            println!("Desktop updates for {tag} already published");
            return Ok(());
        }
        Some(old)
    } else {
        None
    };
    let (files, platforms) = stage(tag, out, &env::var("GITHUB_REPOSITORY")?)?;
    let date = Command::new("date")
        .args(["-u", "+%Y-%m-%dT%H:%M:%S.000Z"])
        .output()?;
    ensure!(date.status.success(), "Could not read UTC date");
    let doc = json!({"version":&tag[1..],"notes":"","pub_date":std::str::from_utf8(&date.stdout)?.trim(),"platforms":platforms});
    let manifest = out.join("latest.json");
    fs::write(&manifest, serde_json::to_vec_pretty(&doc)?)?;
    upload(tag, &files)?;
    // gh --clobber removes the previous file first. Restore on any failed switch.
    let switched = (|| -> Result<()> {
        upload(tag, std::slice::from_ref(&manifest))?;
        let published = download(tag, &out.join("published"))?;
        ensure!(
            fs::read(published)? == fs::read(manifest)?,
            "Desktop updater manifest did not round-trip"
        );
        Ok(())
    })();
    if switched.is_err()
        && let Some(old) = backup
    {
        upload(tag, &[old]).context("Could not restore previous manifest")?;
    }
    switched
}
fn older<'a>(tag: &str, rows: &'a [Release]) -> Vec<&'a str> {
    if !rows
        .iter()
        .any(|r| r.tag_name == tag && r.is_latest && !r.is_draft && !r.is_prerelease)
    {
        return vec![];
    }
    let mut old: Vec<_> = rows
        .iter()
        .filter(|r| !r.is_draft && !r.is_prerelease)
        .map(|r| r.tag_name.as_str())
        .filter(|t| version(t).is_some() && version(t) < version(tag))
        .collect();
    old.sort_unstable_by_key(|t| std::cmp::Reverse(version(t)));
    old
}
fn prune(tag: &str, out: &Path) -> Result<()> {
    let rows = releases()?;
    let old = older(tag, &rows);
    if old.len() < 2 {
        return Ok(());
    }
    // Retain both the previous APK and the release it uses for desktop rollback.
    let keep = manifest_tag(&download(old[0], out)?)?;
    for prev in &old[1..] {
        if *prev != keep {
            println!("Deleting old release {prev}");
            gh(&["delete", prev, "--cleanup-tag", "-y"])?;
        }
    }
    Ok(())
}
fn main() -> Result<()> {
    let mode = env::args().nth(1).unwrap_or_default();
    if matches!(mode.as_str(), "" | "-h" | "--help") {
        println!("publish android | {} | prune", app::DESKTOP);
        return Ok(());
    }
    let tag = env::var("GITHUB_REF_NAME")?;
    ensure!(version(&tag).is_some(), "Expected vMAJOR.MINOR.PATCH");
    let out = tempfile::tempdir()?;
    match mode.as_str() {
        "android" => android(&tag, out.path()),
        app::DESKTOP => desktop(&tag, out.path()),
        "prune" => prune(&tag, out.path()),
        _ => bail!("Unknown release stage"),
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn prune_only_on_live_latest() {
        let mut rows = vec![];
        for tag in [
            "v1.9.0",
            "dictionaries",
            "v1.1.0",
            "v1.10.0",
            "v1.10.1",
            "v1.8.0",
            "v2.0.0",
            "v1.5.0-dev",
            "v1.0.0",
        ] {
            rows.push(Release {
                tag_name: tag.into(),
                is_latest: tag == "v1.10.1",
                is_draft: tag == "v1.8.0",
                is_prerelease: tag == "v1.1.0",
            });
        }
        assert_eq!(older("v1.10.1", &rows), ["v1.10.0", "v1.9.0", "v1.0.0"]);
        assert!(older("v1.9.0", &rows).is_empty());
        for tag in [
            "v1.1.0-test",
            "v1.2",
            "v1.2.3.",
            "v+1.2.3",
            "dictionaries",
            "",
        ] {
            assert!(version(tag).is_none());
        }
    }
    #[test]
    fn refuse_ambiguous_artifacts() -> Result<()> {
        let d = tempfile::tempdir()?;
        let dir = d.path();
        assert!(exactly_one(dir, ".dmg").is_err());
        fs::write(dir.join("a.dmg"), "a")?;
        assert_eq!(exactly_one(dir, ".dmg")?, dir.join("a.dmg"));
        fs::write(dir.join("b.dmg"), "b")?;
        assert!(exactly_one(dir, ".dmg").is_err());
        let path = dir.join("latest.json");
        fs::write(&path, "{}")?;
        assert!(manifest_tag(&path).is_err());
        Ok(())
    }
}
