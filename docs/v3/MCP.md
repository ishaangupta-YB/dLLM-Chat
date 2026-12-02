# Cloud browser over MCP

dLLM Chat exposes its cloud browser as a remote MCP server. Any MCP client (Claude Code, Cursor, Claude Desktop, custom agents) can send a browser task; Mercury 3 drives a real Chromium in an isolated E2B desktop and returns a summary, extracted data and download links.

- Endpoint: `https://dllmchat.vercel.app/api/mcp` (Streamable HTTP, stateless, POST only)
- Auth: `Authorization: Bearer <key>`
- Protocol: `2026-07-28` (no `initialize`, `server/discover`, `Mcp-Method`/`Mcp-Name` headers checked) and `2025-11-25`, `2025-06-18`, `2025-03-26` (stateless `initialize`, no `Mcp-Session-Id`)

## Connect

Claude Code:

```bash
claude mcp add --transport http dllm-browser https://dllmchat.vercel.app/api/mcp --header "Authorization: Bearer YOUR_KEY"
```

JSON config (Cursor and most clients):

```json
{ "mcpServers": { "dllm-browser": { "url": "https://dllmchat.vercel.app/api/mcp", "headers": { "Authorization": "Bearer YOUR_KEY" } } } }
```

Settings → Keys → "Cloud browser for your agents (MCP)" shows the same snippets for the current site.

## Keys

- `MCP_API_KEYS`: comma-separated keys (use long random values, e.g. `openssl rand -base64 32`).
- Built-in tester key: the owner's shared key for internal testers. Only a salted scrypt hash is in the code (the repo is public). `MCP_DISABLE_DEFAULT_KEY=1` turns it off; do that once real keys are handed out.
- Each key has its own quotas (3 open sessions, 10 tasks and 120 requests per minute). Session ids are bound to the key that created them.
- Failed authentication is limited to 20 attempts per minute per IP.
- `MCP_ALLOWED_ORIGINS` (optional): extra browser origins allowed to call the endpoint. Requests with any other `Origin` get 403 (requests without `Origin`, i.e. server-side clients, are fine).

## Tools

### `browser_task`

| Argument | Type | Notes |
| --- | --- | --- |
| `task` | string | What to do and what to return. Required. |
| `start_url` | string | Optional http(s) URL to open first. |
| `session_id` | string | Continue in an existing session (cookies, tabs). |
| `secrets` | object | Credentials, e.g. `{"username": "...", "password": "..."}`. Refer to them in the task as `{{username}}`. The browser types the real value; the model only ever sees the placeholder, and values are scrubbed from every result. |
| `allow_risky_actions` | boolean | Default false. Without it, purchases, payments, deletions and sending messages are refused. Logging in with provided secrets is allowed. |
| `keep_open` | boolean | Default true: the session stays 15 minutes after the call. |
| `reasoning` | `low` \| `medium` \| `high` | Default `medium`. |

Result (`structuredContent`, also as JSON text): `status` (`completed`, `incomplete`, `blocked`), `summary`, `data`, `files[]` (`name`, `mime_type`, `size_bytes`, `url`, `expires_at`), `sources[]`, `session_id`, `session_expires_at`, `live_view_url` (view-only stream of the browser). Each file is also returned as a `resource_link`.

Files are fetched with the browser session's cookies (so downloads behind a login work), capped at 50 MB, and served through signed E2B links that expire with the session. Nothing is stored elsewhere.

A task runs at most about 4 minutes (serverless limit). `status: "incomplete"` means: call again with the same `session_id` and a task like "continue".

Long calls stream `notifications/progress` over SSE when the client sends a `progressToken` and accepts `text/event-stream`. Closing the stream cancels the task.

### `browser_screenshot`

`{ "session_id": "..." }` returns the current page as an image.

### `browser_close`

`{ "session_id": "..." }` ends the session now (its download links stop working).

## Example

```json
{
  "name": "browser_task",
  "arguments": {
    "task": "Log in to https://the-internet.herokuapp.com/login with {{username}} / {{password}}, confirm the secure area message, then download https://www.w3.org/WAI/ER/tests/xhtml/testfiles/resources/pdf/dummy.pdf",
    "secrets": { "username": "tomsmith", "password": "SuperSecretPassword!" }
  }
}
```

## Security notes

- Credentials passed in `secrets` never reach the model. Credentials typed directly into `task` do (Mercury sees the task text); prefer `secrets`.
- Each session is its own E2B desktop; sessions never share cookies. The live view URL is view-only but grants viewing to anyone who has it until the session ends.
- The kill switch and daily budget (Global Config `sandbox`) apply to MCP sessions too, as do the global running cap and the E2B spend limit.
