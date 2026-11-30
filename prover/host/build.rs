//! Embed the released guest so all operators derive the program key in the lobby.
//! A guest upgrade can supply its newly built ELF before replacing the release artifact.
use std::{env, fs, path::PathBuf};

fn main() {
    println!("cargo:rerun-if-env-changed=TEVM_GAMES_GUEST_ELF");
    let elf = env::var_os("TEVM_GAMES_GUEST_ELF")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("../guest/tevm-games.elf"));
    let path = fs::canonicalize(elf).expect("locate SP1 game guest");
    println!("cargo:rerun-if-changed={}", path.display());
    println!("cargo:rustc-env=SP1_ELF_tevm-games-guest={}", path.display());
}
