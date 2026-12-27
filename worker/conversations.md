# Hosted agent conversations

The arcade device creates a random 32-byte base64url owner bearer and keeps it locally. `POST /api/conversations` with that bearer and `{}` creates its conversation or recovers the same ID after a lost response. Requests use `application/json`. Identifiers, attach references and six-digit codes do not grant access to the transcript.

## Attach an agent

1. The owner posts `{}` to `/api/conversations/{id}/pair` and gives the returned `attachRef` to the agent. It expires in ten minutes.
2. The agent generates an RFC 7636 verifier, hashes its ASCII bytes with SHA-256, and base64url-encodes the digest without padding. It posts `{attachRef,agentName,codeChallenge}` to `/api/attach/start`. Only this response contains the six-digit pairing code. Consent must complete within two minutes of the claim.
3. The owner reads `GET /api/conversations/{id}` to see the requesting agent and types the code. It posts `{requestId,approve:true,pairingCode}` to `/consent` under that conversation. A rejection takes `{requestId,approve:false}`. Five incorrect codes invalidate the invitation.
4. The agent posts `{attachRef,requestId,codeVerifier}` to `/api/attach/exchange`. HTTP 409 means approval is pending. Approval gives the agent one minute to exchange. A successful response consumes the invitation and supplies an eight-hour agent bearer, its expiry and the absolute `mcpUrl`. Replacing or revoking an agent invalidates its old bearer and releases unfinished claims. `POST /revoke` clears the active agent and pending invitation. Grant expiry also leaves the conversation unpaired and releases unfinished claims.

## Deliver turns

The owner posts `{id,text,context?}` to `/turns` using a stable client-generated turn ID. Retries return the existing turn. Reusing its ID for different content returns HTTP 409. Context can include the current route, a public wallet address and a compact game state. The owner can cancel unanswered work with `POST /cancel {id}`.

The agent connects to the MCP URL using its bearer and Streamable HTTP JSON. `conversation_read` returns the transcript. `conversation_next` claims the oldest pending turn for five minutes and returns `turn`, `lease` and `expiresAt`. While it is working, additional workers receive `{turn:null}`. `conversation_renew {turnId,lease}` extends a live lease. An expired claim appears pending and can be reclaimed. The old lease cannot submit a reply.

`conversation_respond {turnId,lease,text,actions?}` records a single answer and up to three validated arcade actions. Retrying the same answer with the same lease returns the original result. `arcade_catalog`, `arcade_run` and Smithers Code Mode `run` use the authenticated command registry. Device context comes from the actively claimed turn. The player reviews any wallet action on their device.

The SQLite Durable Objects cap a conversation at 128 turns, an input at 4,096 characters, a reply at 8,192, and an HTTP body at 24 KiB. Separate limits protect creation, pairing, posts and tool calls. The Worker persists credential digests and never records bearer values, code verifiers, or request bodies in logs. [Worker integration test](../test/conversation.test.mjs)

Run `ARCADE_CONVERSATION_BASE_RPC=https://mainnet.base.org node --import=vibelang/register --test test/conversation.test.mjs` to exercise the built Worker, SQLite restart recovery and actual USDC metadata reads. `node test/hosted-conversation.mjs <public-origin>` repeats the agent journey on an existing deployment with a fresh synthetic grant and revokes it on exit.

## Investigate server errors

Filter Worker logs for `conversation_request_failed`. The edge emits one event per HTTP 5xx with `route` (`conversations` or `attach`), `status` and elapsed `durationMs`. For repeated 500s, check Durable Object failures and latency. For 503s during creation, check whether a shard has reached its 12,000-session limit. The event excludes request and response content, identifiers and exception details.
