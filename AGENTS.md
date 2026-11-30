# Tevm Games

Use jj for version control. This repository is independent of Smithers.

Prefer VibeLang for application logic. Author every game's deterministic rules in Zig and compile them to WASM. Draw the board with Zig and raylib. The signed event log determines the result. The renderer consumes the resulting state and can redraw it at any frame rate.

Use Effect UI for the shell, Smithers flows for agent operations, and Tevm Effect and Voltaire Effect for Ethereum. The Base contracts handle game publication, seat fees and settlement. The browser, hub and SP1 guest use the same pinned wasmi runtime. Adding another third-party library requires Will's approval.

Run the web and Worker build, the Node integration suite, and the Foundry suite before shipping. Changes to the visual stage also run the Chromium offline test. Changes to the proof guest require a signed game replay and the real verifier test before publishing a new program key.
