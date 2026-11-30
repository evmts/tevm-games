# Command-K and bring-your-own-agent

**Proposed for Base Arcade.** A player opens one composer with Command-K, Ctrl-K or a visible button. Slash commands execute typed Smithers flows. Plain text goes to the agent the player paired. A wallet confirmation stays with the person who owns the wallet.

## What it feels like

| The player types | What happens |
| --- | --- |
| `/explorer 45000000` | The explorer opens the block directly. No agent turn is needed. |
| `/request 12.50 USDC` | The request flow opens with the amount filled in and asks for the payee if needed. |
| “What would it cost to send 12.50 USDC?” | The paired agent reads the question, calls the fee or preview flow, and replies with the estimate and its block. |
| “Send it” | The agent can prepare a review bound to the asset, amount, recipient, chain and account. Signing requires a fresh action inside the wallet. |
| `/play takeaway` | The game opens from the local catalog. Cached practice works offline. |

The utility catalog, game actions and wallet actions need one typed registration each. Derive the palette entries, slash arguments and Smithers Code Mode capabilities from those registrations. Direct commands and agent requests use the same validation and produce the same results. Mark each registration with its permitted callers. Wallet connection, pairing approval, key export and signing are person-only. An agent can prepare a transaction and observe its receipt.

## Two ways to bring an agent

**From the agent’s own interface.** The player adds the arcade MCP server to their agent. The agent calls Code Mode using its own subscription or credentials. The arcade already supports this for games over local stdio.

**From the arcade.** Typing a question appends it to a conversation, with a durable question ID. A paired agent reads pending questions, invokes the same arcade flows and posts its answer for that ID. Committing the same answer twice returns the original receipt. An unrelated question, a conflicting answer or a revoked attachment is refused. A closed app can recover the conversation and outstanding questions from its last cursor.

Use Smithers’ accepted attach protocol. The player mints a short-lived reference, the agent claims it, and the player approves the displayed pairing code. The grant belongs to that conversation, device or player and its approved actions. Use stdio for a local host and authenticated MCP over Streamable HTTP for a hosted host. The browser can create a conversation before the player connects an Ethereum wallet. Only the paired conversation needs to sync. [Smithers decision 0173](https://github.com/smithersai/smithers/blob/35ddcb889832f86e1689d2f521893849e8348e15/apps/mvp/docs/decisions/0173-byoa-only-mcp-attach-and-jev-config.md) · [Smithers browser acceptance test](https://github.com/smithersai/smithers/blob/35ddcb889832f86e1689d2f521893849e8348e15/apps/mvp/e2e/branch-chat-attach.spec.ts)

## Waking the agent

An ordinary MCP connection lets the agent call tools when its host is running a turn. An idle agent may never ask for the next question. The July 2026 core protocol makes every interaction client-initiated. Older clients may support nested model sampling. Sampling does not grant control of the existing conversation or its tools. [MCP message patterns](https://modelcontextprotocol.io/specification/2026-07-28/basic/patterns) · [Legacy sampling](https://modelcontextprotocol.io/specification/2025-06-18/client/sampling)

For automatic replies, use one opt-in listener **on the agent host**. It waits using the MCP connection, resumes a specific agent session when a question arrives, and reconnects from a cursor. Smithers can implement this once for the local runner. An ACP-speaking agent can receive the turn through its existing session API and keep using arcade MCP for tools. A host-specific wake mechanism can use the same question IDs. A plain MCP client can still read and reply when the player opens it. A subscription notification alone does not start an agent turn. [ACP prompt turns](https://agentclientprotocol.com/protocol/v1/prompt-turn) · [ACP session setup](https://agentclientprotocol.com/protocol/v1/session-setup) · [Claude Code Channels](https://code.claude.com/docs/en/channels)

Report **Waiting for your agent** after persistence, **Working** only after the host claims the question, and **Answered** only after the reply commits. On cancellation, reject late replies for that turn. A retried flow must reuse its idempotency key. Ordinary users can run slash commands with no agent installed.

## Integration boundary

Smithers already implements pairing, conversation reads, replies and revocation. The arcade has game-scoped stdio Code Mode and twenty browser utility forms. To ship this design, expose the utility actions through the shared registry, mount the global composer on every game and utility, adapt the Smithers attachment target to arcade identities, and test wake-up from a real idle host. A hosted browser can use a paired local agent’s outbound connection without exposing a local port to websites. On Mac, agent access stays outside the Keychain and signing process.

A local feasibility test joined the two existing implementations. A test client paired through the real Smithers attachment routes, read “Which games can I play?”, queried the unmodified arcade MCP server over stdio, and posted its catalog answer. Repeating the reply produced one answer in the transcript. Revocation made the next read return HTTP 401. The test drove the client explicitly. Automatic wake-up and the production arcade composer remain implementation work.
