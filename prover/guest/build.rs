//! Compiles crypto.zig into a static library for the crate's target and links it.
//! Needs `zig` on PATH, or the ZIG environment variable set to the compiler.
use std::{env, path::PathBuf, process::Command};

fn main() {
    println!("cargo:rerun-if-changed=crypto.zig");
    println!("cargo:rerun-if-changed=build.rs");
    println!("cargo:rerun-if-env-changed=ZIG");

    let out = PathBuf::from(env::var("OUT_DIR").expect("OUT_DIR"));
    let arch = env::var("CARGO_CFG_TARGET_ARCH").unwrap_or_default();
    let host = env::var("HOST").unwrap_or_default();
    let target = env::var("TARGET").unwrap_or_default();
    let zig = env::var("ZIG").unwrap_or_else(|_| "zig".to_string());
    let lib = out.join("libtevm_guest_crypto.a");

    let mut cmd = Command::new(&zig);
    cmd.arg("build-lib")
        .arg("crypto.zig")
        .arg("--name")
        .arg("tevm_guest_crypto")
        .arg("-static")
        .arg("-O")
        .arg("ReleaseFast")
        .arg("-fstrip")
        .arg("-fsingle-threaded")
        .arg("-fno-compiler-rt")
        .arg("-ffunction-sections")
        .arg("-fno-unwind-tables")
        .arg("--cache-dir")
        .arg(out.join("zig-cache"))
        .arg(format!("-femit-bin={}", lib.display()));

    if arch == "riscv32" {
        // SP1 executes rv32im with the ilp32 soft-float ABI.
        cmd.args(["-target", "riscv32-freestanding-none", "-mcpu", "generic_rv32+m"]);
    } else if target == host {
        cmd.arg("-fPIC");
    } else {
        panic!("crypto.zig: unsupported cross target {target}; build for the host or for the SP1 guest");
    }

    let status = cmd
        .status()
        .unwrap_or_else(|e| panic!("cannot run `{zig}` (set ZIG to the Zig compiler): {e}"));
    assert!(status.success(), "zig build-lib crypto.zig failed");

    println!("cargo:rustc-link-search=native={}", out.display());
    println!("cargo:rustc-link-lib=static=tevm_guest_crypto");
}
