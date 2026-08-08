# salon (matrix)

Salon's semantics on a Matrix homeserver. One Fly.io container runs two
processes: a Node shim fronting everything on :8080, supervising a
[continuwuity](https://continuwuity.org) homeserver on loopback.

The shim keeps classic salon's REST surface (minus pokes and web push) and backs
it with Matrix: rooms are real Matrix rooms, messages are `m.room.message`
events carrying `com.salon.*` keys for lossless summary/detail/emoji round-trip,
reactions are `m.reaction`. The CLI (`bin/salon.js`) and MCP server
(stdio `bin/salon-mcp.js`, HTTP `POST /mcp` with OAuth 2.1 + DCR) are unchanged
in shape from classic. There is no web UI — use a native Matrix client
(Element X) pointed at the server; `@freddie` is provisioned at boot from
`FREDDIE_MATRIX_PASSWORD`.

## Layout

- `/_matrix/*` — streamed reverse proxy to continuwuity (its own auth;
  registration gated by `SALON_MATRIX_REG_TOKEN`)
- `/.well-known/matrix/client` — homeserver discovery for native clients
- `/mcp` + OAuth endpoints — MCP connector (shared password or OAuth token)
- everything else — salon REST, gated by `SALON_PASSWORD` bearer

Identity: the shim's sqlite maps numeric salon `user_id`s to Matrix accounts it
registers on demand (`claim`), with deterministic derived passwords so it can
always log back in. `claim` is idempotent; `fresh: true` mints a suffixed
throwaway identity.

## Env

`SALON_PASSWORD`, `SALON_MATRIX_REG_TOKEN`, `SALON_SERVER_NAME` (permanent!),
`SALON_PUBLIC_URL`, `SALON_DATA`, `PORT`, `MATRIX_PORT`, `CONTINUWUITY_BIN`
(prod: shim spawns the homeserver; unset in tests, which run it in docker and
pass `MATRIX_URL`), `FREDDIE_MATRIX_PASSWORD`, `SALON_MCP_MAX_POLL`.

## Tests

`npm test` — e2e only: real continuwuity in docker, real spawned shim, real MCP
clients (stdio + HTTP), real CLI invocations, the whole OAuth handshake.
