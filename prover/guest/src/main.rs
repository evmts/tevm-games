//! SP1 guest: stdin is one raw witness buffer, the commit is the raw 160-byte
//! `abi.encode(openingHash, head, count, stateHash, result)`.
//!
//! On a native target the same binary replays a witness file without SP1:
//! `tevm-games-guest <witness.bin>` prints the public values as hex.
#![cfg_attr(target_os = "zkvm", no_main)]

#[cfg(target_os = "zkvm")]
sp1_zkvm::entrypoint!(main);

#[cfg(target_os = "zkvm")]
pub fn main() {
    let witness = sp1_zkvm::io::read_vec();
    match tevm_games_proof::verify(&witness) {
        Ok(public) => sp1_zkvm::io::commit_slice(&public),
        Err(reject) => panic!("witness rejected: {reject:?}"),
    }
}

#[cfg(not(target_os = "zkvm"))]
fn main() {
    let path = std::env::args().nth(1).unwrap_or_else(|| {
        eprintln!("usage: tevm-games-guest <witness.bin>");
        std::process::exit(2)
    });
    let witness = std::fs::read(&path).unwrap_or_else(|e| {
        eprintln!("cannot read {path}: {e}");
        std::process::exit(2)
    });
    match tevm_games_proof::verify(&witness) {
        Ok(public) => {
            let hex: String = public.iter().map(|b| format!("{b:02x}")).collect();
            println!("0x{hex}");
        }
        Err(reject) => {
            eprintln!("witness rejected: {reject:?}");
            std::process::exit(1)
        }
    }
}
