//! Host CLI for the Tevm Games settlement proof.
//!
//!   tevm-games-prover --key
//!   tevm-games-prover --execute --witness <witness.bin> [--out <dir>]
//!   tevm-games-prover --prove   --witness <witness.bin>  --out <dir>
//!
//! stdin is the raw witness written by prover/witness.mjs. The commit is the raw 160 bytes
//! abi.encode(openingHash, head, count, stateHash, result). `--prove` produces a real Groth16
//! proof for Sp1SettlementVerifier. The mock prover is refused.

use std::{
    env, fs,
    path::{Path, PathBuf},
    process::{self, ExitCode},
    time::{SystemTime, UNIX_EPOCH},
};

use sp1_sdk::{
    blocking::{ProveRequest, Prover, ProverClient},
    include_elf, Elf, HashableKey, ProvingKey, SP1Stdin,
};

#[cfg(test)]
mod tests;

const ELF: Elf = include_elf!("tevm-games-guest");
const PUBLIC_VALUES_LEN: usize = 160;
/// First four bytes of an SP1 v6.1 Groth16 proof. The on-chain verifier routes on this selector.
const GROTH16_SELECTOR: [u8; 4] = [0x43, 0x88, 0xa2, 0x1c];
/// Every file `--prove` writes.
const PROOF_ARTIFACTS: [&str; 5] = ["proof.sp1", "proof.bin", "public.bin", "vkey.txt", "settlement.json"];

const USAGE: &str = "usage:
  tevm-games-prover --key
  tevm-games-prover --execute --witness <witness.bin> [--out <dir>]
  tevm-games-prover --prove   --witness <witness.bin>  --out <dir>
  tevm-games-prover --help

  --key       print the program verification key (Sp1SettlementVerifier.programVKey)
  --execute   run the guest without proving; print the public values and cycle count
              --out writes public.bin, unless <dir> holds a proof for different values
  --prove     produce and verify a Groth16 proof; write proof.bin, public.bin, vkey.txt,
              settlement.json and proof.sp1 to <dir>
  --help, -h  print this message

The prover runs on the local CPU. Leave SP1_PROVER unset or set it to cpu.";

enum Action {
    Key,
    Execute,
    Prove,
}

struct Args {
    action: Action,
    witness: Option<PathBuf>,
    out: Option<PathBuf>,
}

/// Returns `None` when help was requested.
fn parse_args(mut args: impl Iterator<Item = String>) -> Result<Option<Args>, String> {
    let mut action = None;
    let mut witness = None;
    let mut out = None;
    fn set(a: Action, slot: &mut Option<Action>) -> Result<(), String> {
        if slot.is_some() {
            return Err("choose exactly one of --key, --execute, --prove".to_string());
        }
        *slot = Some(a);
        Ok(())
    }
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--key" => set(Action::Key, &mut action)?,
            "--execute" => set(Action::Execute, &mut action)?,
            "--prove" => set(Action::Prove, &mut action)?,
            "--witness" => witness = Some(PathBuf::from(args.next().ok_or("--witness needs a path")?)),
            "--out" => out = Some(PathBuf::from(args.next().ok_or("--out needs a directory")?)),
            "--help" | "-h" => return Ok(None),
            other => return Err(format!("unknown argument {other}")),
        }
    }
    let action = action.ok_or("choose one of --key, --execute, --prove")?;
    Ok(Some(Args { action, witness, out }))
}

fn hex(bytes: &[u8]) -> String {
    let mut s = String::with_capacity(2 + bytes.len() * 2);
    s.push_str("0x");
    for b in bytes {
        s.push_str(&format!("{b:02x}"));
    }
    s
}

struct Claim<'a> {
    opening_hash: &'a [u8],
    head: &'a [u8],
    count: u64,
    state_hash: &'a [u8],
    result: u8,
}

/// Splits the committed bytes into the five ABI words and checks the padding of the two integers.
fn claim_of(public: &[u8]) -> Result<Claim<'_>, String> {
    if public.len() != PUBLIC_VALUES_LEN {
        return Err(format!("guest committed {} bytes, expected {PUBLIC_VALUES_LEN}", public.len()));
    }
    if public[64..88].iter().any(|b| *b != 0) || public[128..159].iter().any(|b| *b != 0) {
        return Err("public values are not abi.encode(bytes32,bytes32,uint64,bytes32,uint8)".to_string());
    }
    let mut count = [0u8; 8];
    count.copy_from_slice(&public[88..96]);
    Ok(Claim {
        opening_hash: &public[0..32],
        head: &public[32..64],
        count: u64::from_be_bytes(count),
        state_hash: &public[96..128],
        result: public[159],
    })
}

fn print_claim(claim: &Claim<'_>) {
    println!("openingHash            {}", hex(claim.opening_hash));
    println!("eventStreamCommitment  {}", hex(claim.head));
    println!("eventCount             {}", claim.count);
    println!("finalStateHash         {}", hex(claim.state_hash));
    println!("result                 {}", claim.result);
}

fn write(dir: &Path, name: &str, bytes: &[u8]) -> Result<(), String> {
    let path = dir.join(name);
    fs::write(&path, bytes).map_err(|e| format!("cannot write {}: {e}", path.display()))
}

/// Creates a new directory inside `dir`, so its files can be renamed into place.
fn create_staging(dir: &Path) -> Result<PathBuf, String> {
    let nanos = SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_nanos());
    let staging = dir.join(format!(".tevm-games-prover-{}-{nanos}", process::id()));
    fs::create_dir(&staging).map_err(|e| format!("cannot write to {}: {e}", dir.display()))?;
    Ok(staging)
}

/// Checks that `dir` accepts new entries, before any proving work.
fn check_writable(dir: &Path) -> Result<(), String> {
    let probe = create_staging(dir)?;
    fs::remove_dir(&probe).map_err(|e| format!("cannot remove {}: {e}", probe.display()))
}

/// Moves a complete staged proof into `dir`, replacing any earlier one.
fn publish(staging: &Path, dir: &Path) -> Result<(), String> {
    for name in PROOF_ARTIFACTS {
        let (from, to) = (staging.join(name), dir.join(name));
        fs::rename(&from, &to)
            .map_err(|e| format!("cannot move {} to {}: {e}", from.display(), to.display()))?;
    }
    // The proof is in place; a leftover empty directory is harmless.
    let _ = fs::remove_dir(staging);
    Ok(())
}

/// Writes `--execute` output without pairing one game's public values with another game's proof.
fn write_public(dir: &Path, public: &[u8]) -> Result<(), String> {
    let has_proof =
        ["proof.sp1", "proof.bin", "settlement.json"].iter().any(|name| dir.join(name).exists());
    let same_game = fs::read(dir.join("public.bin")).is_ok_and(|existing| existing == public);
    if has_proof && !same_game {
        return Err(format!(
            "{} holds a proof without matching public values; choose another --out directory",
            dir.display()
        ));
    }
    write(dir, "public.bin", public)
}

fn run() -> Result<(), String> {
    let Some(args) = parse_args(env::args().skip(1)).map_err(|e| format!("{e}\n\n{USAGE}"))? else {
        println!("{USAGE}");
        return Ok(());
    };

    if let Ok(backend) = env::var("SP1_PROVER") {
        if !backend.eq_ignore_ascii_case("cpu") {
            return Err("Set SP1_PROVER=cpu to run the local settlement prover".to_string());
        }
    }
    if env::var_os("RUST_LOG").is_some() {
        sp1_sdk::utils::setup_logger();
    }
    let client = ProverClient::builder().cpu().build();

    if let Action::Key = args.action {
        let pk = client.setup(ELF).map_err(|e| format!("guest setup failed: {e}"))?;
        println!("{}", pk.verifying_key().bytes32());
        return Ok(());
    }

    let witness_path = args.witness.ok_or_else(|| format!("--witness is required\n\n{USAGE}"))?;
    let witness =
        fs::read(&witness_path).map_err(|e| format!("cannot read {}: {e}", witness_path.display()))?;
    let mut stdin = SP1Stdin::new();
    stdin.write_slice(&witness);

    if let Some(dir) = &args.out {
        fs::create_dir_all(dir).map_err(|e| format!("cannot create {}: {e}", dir.display()))?;
        if let Action::Prove = args.action {
            check_writable(dir)?;
        }
    }

    match args.action {
        Action::Key => unreachable!(),
        Action::Execute => {
            let (public, report) =
                client.execute(ELF, stdin).run().map_err(|e| format!("guest rejected the witness: {e}"))?;
            let bytes = public.to_vec();
            let claim = claim_of(&bytes)?;
            print_claim(&claim);
            println!("publicValues           {}", hex(&bytes));
            println!("cycles                 {}", report.total_instruction_count());
            if let Some(dir) = &args.out {
                write_public(dir, &bytes)?;
            }
        }
        Action::Prove => {
            let dir = args.out.ok_or_else(|| format!("--prove needs --out <dir>\n\n{USAGE}"))?;

            // Fail fast, and for free, on a witness the guest rejects.
            eprintln!("Replaying signed game in SP1");
            let (expected, _) = client
                .execute(ELF, stdin.clone())
                .run()
                .map_err(|e| format!("guest rejected the witness: {e}"))?;
            let expected = expected.to_vec();
            claim_of(&expected)?;

            eprintln!("Preparing guest verification key");
            let pk = client.setup(ELF).map_err(|e| format!("guest setup failed: {e}"))?;
            let vk = pk.verifying_key();
            eprintln!("Generating Groth16 proof");
            let proof =
                client.prove(&pk, stdin).groth16().run().map_err(|e| format!("proving failed: {e}"))?;
            eprintln!("Verifying Groth16 proof");
            client.verify(&proof, vk, None).map_err(|e| format!("proof does not verify: {e}"))?;

            let public = proof.public_values.to_vec();
            if public != expected {
                return Err("proof public values differ from execution".to_string());
            }
            let claim = claim_of(&public)?;
            let proof_bytes = proof.bytes();
            if proof_bytes.len() <= GROTH16_SELECTOR.len() || proof_bytes[..4] != GROTH16_SELECTOR {
                return Err(format!(
                    "proof selector is {}, expected {} (SP1 v6.1 Groth16)",
                    hex(&proof_bytes[..proof_bytes.len().min(4)]),
                    hex(&GROTH16_SELECTOR),
                ));
            }
            let vkey = vk.bytes32();

            // Save the full proof first, so a later write failure cannot discard it.
            let staging = create_staging(&dir)?;
            let saved = staging.join("proof.sp1");
            proof.save(&saved).map_err(|e| format!("cannot write {}: {e}", saved.display()))?;
            write(&staging, "proof.bin", &proof_bytes)?;
            write(&staging, "public.bin", &public)?;
            write(&staging, "vkey.txt", format!("{vkey}\n").as_bytes())?;
            let settlement = format!(
                "{{\n  \"programVKey\": \"{vkey}\",\n  \"openingHash\": \"{}\",\n  \"eventStreamCommitment\": \"{}\",\n  \"eventCount\": {},\n  \"finalStateHash\": \"{}\",\n  \"result\": {},\n  \"publicValues\": \"{}\",\n  \"proof\": \"{}\"\n}}\n",
                hex(claim.opening_hash),
                hex(claim.head),
                claim.count,
                hex(claim.state_hash),
                claim.result,
                hex(&public),
                hex(&proof_bytes),
            );
            write(&staging, "settlement.json", settlement.as_bytes())?;
            publish(&staging, &dir)?;

            print_claim(&claim);
            println!("programVKey            {vkey}");
            println!("proof                  {} bytes in {}", proof_bytes.len(), dir.join("proof.bin").display());
        }
    }
    Ok(())
}

fn main() -> ExitCode {
    match run() {
        Ok(()) => ExitCode::SUCCESS,
        Err(message) => {
            eprintln!("{message}");
            ExitCode::FAILURE
        }
    }
}
