//! Embed the released guest so all operators derive the program key in the lobby.
//! A guest upgrade can supply its newly built ELF before replacing the release artifact.
//! A relative TEVM_GAMES_GUEST_ELF is resolved from prover/host, where Cargo runs this script.
use std::{
    env, fs,
    path::{Path, PathBuf},
};

pub fn locate(elf: &Path) -> Result<PathBuf, String> {
    fs::canonicalize(elf).map_err(|e| {
        format!("cannot find SP1 game guest {} (relative paths start at prover/host): {e}", elf.display())
    })
}

fn main() {
    println!("cargo:rerun-if-env-changed=TEVM_GAMES_GUEST_ELF");
    let elf = env::var_os("TEVM_GAMES_GUEST_ELF")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("../guest/tevm-games.elf"));
    let path = locate(&elf).unwrap_or_else(|e| panic!("{e}"));
    println!("cargo:rerun-if-changed={}", path.display());
    println!("cargo:rustc-env=SP1_ELF_tevm-games-guest={}", path.display());
}
