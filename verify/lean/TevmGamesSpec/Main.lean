import TevmGamesSpec.Abi
import TevmGamesSpec.Takeaway
import TevmGamesSpec.Lines

/-!
# Differential oracle

`lake exe tevm-games-lean-ref` reads one call per line on standard input:

    <game> <op> <stateLen> <stateHex> <seat> <moveLen> <moveHex>

`game` is `takeaway` or `lines`, `op` is `initial`, `step` or `result`, the lengths and the
seat are decimal `i32` values, and a hex field is lower-case hex or `-` for no bytes. It
answers `<status> <outputHex>` per line, or `error` for a line it cannot parse.
`test/differential.mjs` compares each answer with the compiled Zig module.
-/

namespace TevmGames.Oracle

def hexDigit (n : Nat) : Char :=
  if n < 10 then Char.ofNat (48 + n) else Char.ofNat (87 + n)

def hexOfBytes (bytes : List Nat) : String :=
  bytes.foldl (fun acc b => (acc.push (hexDigit (b / 16))).push (hexDigit (b % 16))) ""

def hexVal (c : Char) : Option Nat :=
  if 48 ≤ c.toNat ∧ c.toNat ≤ 57 then some (c.toNat - 48)
  else if 97 ≤ c.toNat ∧ c.toNat ≤ 102 then some (c.toNat - 87)
  else none

def bytesOfHex : List Char → Option (List Nat)
  | [] => some []
  | a :: b :: rest =>
    match hexVal a, hexVal b, bytesOfHex rest with
    | some hi, some lo, some tail => some ((hi * 16 + lo) :: tail)
    | _, _, _ => none
  | _ => none

def parseBytes (cs : List Char) : Option (List Nat) :=
  if cs = ['-'] then some [] else bytesOfHex cs

def natOfDigits : List Char → Option Nat
  | [] => none
  | cs => cs.foldlM (fun acc c =>
      if 48 ≤ c.toNat ∧ c.toNat ≤ 57 then some (acc * 10 + (c.toNat - 48)) else none) 0

def intOfChars : List Char → Option Int
  | '-' :: rest => (natOfDigits rest).map (fun n => -(n : Int))
  | cs => (natOfDigits cs).map (fun n => (n : Int))

def splitSpaces (cs : List Char) : List (List Char) :=
  let parts := cs.foldr
    (fun c (acc : List Char × List (List Char)) =>
      if c = ' ' then ([], acc.1 :: acc.2) else (c :: acc.1, acc.2))
    ([], [])
  parts.1 :: parts.2

def rulesOf (name : List Char) : Option Rules :=
  if name = "takeaway".toList then some Takeaway.rules
  else if name = "lines".toList then some Lines.rules
  else none

def call (r : Rules) (op : List Char) (stateLen : Int) (state : List Nat) (seat moveLen : Int)
    (move : List Nat) : Option Outcome :=
  if op = "initial".toList then some (gameInitial r)
  else if op = "step".toList then some (gameStep r stateLen state seat moveLen move)
  else if op = "result".toList then some (gameResult r stateLen state)
  else none

def render (o : Outcome) : String :=
  toString o.status ++ " " ++ (if o.output.isEmpty then "-" else hexOfBytes o.output)

def answer (line : String) : String :=
  let cs := line.toList.filter (fun c => c != '\n' && c != '\r')
  match splitSpaces cs with
  | [game, op, stateLen, stateHex, seat, moveLen, moveHex] =>
    match rulesOf game, intOfChars stateLen, parseBytes stateHex, intOfChars seat,
        intOfChars moveLen, parseBytes moveHex with
    | some r, some sl, some sb, some st, some ml, some mb =>
      match call r op sl sb st ml mb with
      | some o => render o
      | none => "error"
    | _, _, _, _, _, _ => "error"
  | _ => "error"

partial def loop (stdin stdout : IO.FS.Stream) : IO Unit := do
  let line ← stdin.getLine
  if line.isEmpty then
    return ()
  stdout.putStrLn (answer line)
  loop stdin stdout

end TevmGames.Oracle

def main : IO Unit := do
  TevmGames.Oracle.loop (← IO.getStdin) (← IO.getStdout)
