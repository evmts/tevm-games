//! Builds the guest ELF with the Succinct toolchain. `include_elf!` in main.rs embeds it.
fn main() {
    println!("cargo:rerun-if-env-changed=TEVM_GAMES_GUEST_ELF");
    if let Some(elf) = std::env::var_os("TEVM_GAMES_GUEST_ELF") {
        let path = std::fs::canonicalize(elf).expect("locate prebuilt SP1 guest");
        println!("cargo:rerun-if-changed={}", path.display());
        println!("cargo:rustc-env=SP1_ELF_tevm-games-guest={}", path.display());
        return;
    }
    println!("cargo:rerun-if-changed=../guest/src");
    println!("cargo:rerun-if-changed=../guest/crypto.zig");
    println!("cargo:rerun-if-changed=../guest/build.rs");
    println!("cargo:rerun-if-changed=../guest/Cargo.toml");
    println!("cargo:rerun-if-changed=../guest/Cargo.lock");
    println!("cargo:rerun-if-env-changed=ZIG");
    println!("cargo:rerun-if-changed=../../runtime/Cargo.toml");
    println!("cargo:rerun-if-changed=../../runtime/src");
    sp1_build::build_program_with_args("../guest", sp1_build::BuildArgs {
        locked: true,
        ..Default::default()
    });
}
