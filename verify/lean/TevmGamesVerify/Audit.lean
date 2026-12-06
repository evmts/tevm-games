import Lean
import TevmGamesVerify.Abi
import TevmGamesVerify.Takeaway
import TevmGamesVerify.Lines
import TevmGamesVerify.Channel
import TevmGamesVerify.Lobby

/-!
# Axiom audit

`#audit_tevm_games` walks every theorem in the `TevmGames` namespace and fails the build
if one depends on `sorryAx`, on `Lean.ofReduceBool` (`native_decide`), or on any axiom
other than Lean's standard `propext`, `Classical.choice` and `Quot.sound`. It also fails
if it finds no theorem, so an empty or mis-imported proof tree cannot pass.
-/

open Lean Elab Command in
elab "#audit_tevm_games" : command => do
  let env ← getEnv
  let allowed : List Name := [``propext, ``Classical.choice, ``Quot.sound]
  let inVerify (name : Name) : Bool :=
    match env.getModuleIdxFor? name with
    | some idx => (`TevmGamesVerify).isPrefixOf env.header.moduleNames[idx.toNat]!
    | none => false
  let names := env.constants.fold (init := (#[] : Array Name)) fun acc name info =>
    match info with
    | .thmInfo _ => if (`TevmGames).isPrefixOf name then acc.push name else acc
    | _ => acc
  let proved := names.filter fun name => inVerify name && !name.isInternal
  if proved.size < 85 then
    throwError "axiom audit found only {proved.size} theorems in TevmGamesVerify; expected at least 85"
  for name in names do
    for ax in (← Lean.collectAxioms name) do
      unless allowed.contains ax do
        throwError "{name} depends on the forbidden axiom {ax}"
  logInfo m!"axiom audit: {proved.size} theorems in TevmGamesVerify, {names.size} with generated lemmas, standard axioms only"

#audit_tevm_games
