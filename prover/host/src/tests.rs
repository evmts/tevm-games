use super::*;

#[allow(dead_code)]
#[path = "../build.rs"]
mod build_script;

/// A fresh directory, removed when the test ends.
struct TempDir(PathBuf);

impl TempDir {
    fn new(name: &str) -> Self {
        let dir = env::temp_dir().join(format!("tevm-games-prover-{name}-{}", process::id()));
        fs::create_dir(&dir).unwrap();
        TempDir(dir)
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn parse(args: &[&str]) -> Result<Option<Args>, String> {
    parse_args(args.iter().map(|arg| arg.to_string()))
}

#[test]
fn arguments_are_checked() {
    assert!(matches!(parse(&["--prove", "--help"]), Ok(None)));
    assert!(matches!(parse(&["--key"]), Ok(Some(Args { action: Action::Key, .. }))));
    for bad in [&["--key", "--prove"][..], &["--execute", "--witness"], &["--prove", "--out"], &[]] {
        assert!(parse(bad).is_err());
    }
}

#[cfg(unix)]
#[test]
fn read_only_output_is_rejected_before_proving() {
    use std::os::unix::fs::PermissionsExt;

    let tmp = TempDir::new("read-only");
    fs::set_permissions(&tmp.0, fs::Permissions::from_mode(0o555)).unwrap();
    // Root ignores directory permissions, so the check only applies when they are enforced.
    let enforced = fs::write(tmp.0.join("probe"), b"").is_err();
    let result = check_writable(&tmp.0);
    fs::set_permissions(&tmp.0, fs::Permissions::from_mode(0o755)).unwrap();
    assert!(!enforced || result.is_err());
}

#[test]
fn writable_check_leaves_nothing_behind() {
    let tmp = TempDir::new("writable");
    check_writable(&tmp.0).unwrap();
    assert_eq!(fs::read_dir(&tmp.0).unwrap().count(), 0);
}

#[test]
fn execute_keeps_an_existing_proof_consistent() {
    let tmp = TempDir::new("execute");
    write_public(&tmp.0, b"A").unwrap();
    write_public(&tmp.0, b"B").unwrap();
    write(&tmp.0, "proof.bin", b"proof of B").unwrap();
    write_public(&tmp.0, b"B").unwrap();
    assert!(write_public(&tmp.0, b"C").is_err());
    assert_eq!(fs::read(tmp.0.join("public.bin")).unwrap(), b"B");
}

#[test]
fn publish_replaces_the_whole_set() {
    let tmp = TempDir::new("publish");
    let staging = create_staging(&tmp.0).unwrap();
    for name in PROOF_ARTIFACTS {
        write(&tmp.0, name, b"old").unwrap();
        write(&staging, name, b"new").unwrap();
    }
    publish(&staging, &tmp.0).unwrap();
    for name in PROOF_ARTIFACTS {
        assert_eq!(fs::read(tmp.0.join(name)).unwrap(), b"new");
    }
    assert!(!staging.exists());
}

#[test]
fn missing_guest_error_names_the_path() {
    let error = build_script::locate(Path::new("missing/guest.elf")).unwrap_err();
    assert!(error.contains("missing/guest.elf"), "{error}");
}

#[test]
fn claim_checks_length_and_padding() {
    let mut public = [0u8; PUBLIC_VALUES_LEN];
    public[88..96].fill(0xff);
    public[159] = 2;
    let claim = claim_of(&public).ok().unwrap();
    assert_eq!((claim.count, claim.result), (u64::MAX, 2));
    for index in [64, 87, 128, 158] {
        let mut bad = public;
        bad[index] = 1;
        assert!(claim_of(&bad).is_err());
    }
    assert!(claim_of(&public[..159]).is_err());
    assert!(claim_of(&[0; 161]).is_err());
}
