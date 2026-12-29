# Use the arcade from Command-K

Open **Commands** anywhere in the web or Mac app, or press **⌘K** (Ctrl-K on Windows and Linux). Search for a tool with the arrow keys, or type a slash command and press Enter to see its arguments. Run it from the palette. Escape returns focus to the control you left.

| Try | Result |
| --- | --- |
| `/explorer 45000000` | Read the Base block and open it in the explorer. |
| `/request 12.50 USDC` | Prepare a USDC payment request. |
| `/restart` | Restart local practice on this game. In an authored game this replaces only its saved moves, even offline. |
| `/play takeaway`, then `/move 2` | Start local practice and take two counters. |
| `/play lines computer` | Practice alone. You hold seat 0 and the computer answers each move. |
| `/invite volley` | Open a free table and get the link to send to a friend. |
| `/send 12.50 USDC to 0x…` | Review the recipient and amount before opening your wallet. |
| “Look up Base block 45000000 and show me its hash” | Ask your paired agent and open its suggested explorer command. |

The palette covers the twenty Base utilities, games, tables, explorer and wallet. Offline practice and cached authored games run locally. Live chain reads and multiplayer submissions need a connection. A live move, a transaction and a native wallet action each require a player gesture. The Mac app opens native wallet screens for key management.

## Pair an agent

Agent chat runs on the hosted arcade. On a local server, choose **Create** to connect your agent over MCP.

1. Open **Commands → Agent chat → Connect an agent**.
2. On the machine that runs your agent, paste the command shown in the app. It downloads a Node.js connector, checks its SHA-256 digest and prompts for your agent. Use Node 22 or newer. Claude Code and Codex use the account already signed in on that machine.
3. Enter the six-digit code from the terminal in the arcade and approve. Leave the listener running. Type a question directly into Command-K and press Enter. Closing the palette or reloading the app preserves the conversation.
4. Click an action in a reply to review its parameters. Use **Disconnect agent** to revoke access. If you close the listener, use the reconnect command it printed.

A question can include your current arcade route, connected public wallet address and active game board. Its conversation grant permits public reads, action suggestions and replies. Wallet signing stays on the device. Queued, working and answered states reflect submission, agent claim and committed reply. A conversation holds 128 messages. A message it cannot accept is marked failed with the reason, and you can remove it.

If a message cannot be sent, earlier replies still update. The unsent message stays queued ahead of later messages. Choose **Try again** to retry or **Cancel message** to remove it.

## Other agent hosts

For an Agent Client Protocol host, append `--agent acp --bin /path/to/agent -- <agent arguments>` to the pairing command. The executable must speak ACP over stdio. The listener delivers each question to that host and supplies the arcade read tools via MCP.

For a host that only supports MCP, append `--agent mcp` and add the printed stdio server configuration to your host. On a turn, ask it to use `conversation_next`, look up commands with `arcade_catalog`, call `arcade_run` or Smithers Code Mode (`run`), and commit the answer with `conversation_respond`. An idle MCP-only host needs a user-initiated turn or its own wake integration. The Claude Code, Codex and ACP listeners can start turns while the host machine is online.

The signed Mac app bundles the web palette. Web and Mac keep separate device grants, so pair each device on which you want to ask questions. [Mac installation](../native/README.md) · [Attachment and MCP protocol](../worker/conversations.md)
