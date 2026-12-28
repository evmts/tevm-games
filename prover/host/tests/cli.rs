use std::process::Command;

#[test]
fn help_prints_usage_and_succeeds() {
    for flag in ["--help", "-h"] {
        let output = Command::new(env!("CARGO_BIN_EXE_tevm-games-prover")).arg(flag).output().unwrap();
        assert!(output.status.success(), "{flag} failed");
        assert!(String::from_utf8_lossy(&output.stdout).starts_with("usage:"));
        assert!(output.stderr.is_empty());
    }
}
