# Microsoft 365 plugin

Trusted server-side TritonAI Harness provider for bounded Microsoft 365 mail, calendar, chat, and
OneDrive file access. Mail, calendar, chat, and OneDrive file reads are enabled by default. Draft
creation, mail organization, calendar writes, chat send, and OneDrive file writes are separate opt-in
capabilities.

## Capability and authorization surface

| Capability          | Access  | Delegated scope       | Fixed actions                                 |
| ------------------- | ------- | --------------------- | --------------------------------------------- |
| `mail.read`         | Default | `Mail.Read`           | Search and read messages and attachments      |
| `mail.draft.create` | Opt-in  | `Mail.ReadWrite`      | Create an unsent draft or in-thread reply     |
| `mail.organize`     | Opt-in  | `Mail.ReadWrite`      | Create folders and move/archive messages      |
| `calendar.read`     | Default | `Calendars.Read`      | Read events, attachments and shared free/busy |
| `calendar.write`    | Opt-in  | `Calendars.ReadWrite` | Create or edit an event                       |
| `chat.read`         | Default | `Chat.Read`           | List chats and read bounded message history   |
| `chat.write`        | Opt-in  | `Chat.ReadWrite`      | Send plain text to an existing chat           |
| `files.read`        | Default | `Files.Read`          | List, search, and read OneDrive files         |
| `files.write`       | Opt-in  | `Files.ReadWrite`     | Create folders/files, replace content, rename |

The provider never requests `Mail.Send`, application permissions, `.default`, or a client secret.
It exposes no generic Graph request, raw URL, arbitrary OData, mail send/delete, event delete,
invitation response, chat creation, message edit/delete, or OneDrive delete, move, copy, share, or
permission surface. Entra can return additive Graph scopes already consented for the same public
client; those never become Harness capabilities.
Draft creation and mail organization remain separate product capabilities even though both use
`Mail.ReadWrite`; selecting either one never enables the other.

Reply drafts use Graph `createReply` or `createReplyAll`, which create the unsent draft inside the
original message's conversation with Outlook's quoted history. Microsoft documents that these
actions' `comment` parameter isn't part of the draft body, so the provider sends no comment. Instead
it updates the new draft's body, placing the escaped plain-text reply above the quoted history and
keeping its line breaks, indentation, and repeated spaces. Both steps need only `Mail.ReadWrite`.
Graph ignores `$select` on these actions and returns the quoted thread, so the create response may
be up to 4 MiB and the update response up to 5 MiB. Only a Graph refusal proves no draft was created;
any other failure reports that the draft exists or may exist rather than inviting a duplicate retry. The
receipt lists at most 50 addresses per recipient field and sets `recipientsTruncated` when a
reply-all draft has more.

`chat.write` deliberately uses the tenant's already-approved `Chat.ReadWrite` delegated scope rather
than introducing a new `ChatMessage.Send` approval. The capability and provider still expose only
the fixed send-to-existing-chat action; the additional delegated authority has no generic endpoint
or tool through which it can be exercised.

`files.read` and `files.write` address only the signed-in user's OneDrive (`/me/drive`). Microsoft's
`Files.ReadWrite` scope also authorizes deleting, moving, and sharing any file the user owns; this
package exposes only the fixed folder-create, new-file upload, content-replace, and rename actions.
New-file uploads use `@microsoft.graph.conflictBehavior` `fail` or `rename` and never replace an
existing file; replacing content requires the exact item ID and the separate content-update tool.
`files.write` does not enable the `files.read` tools.

The fixed endpoints follow the Microsoft Graph contracts for [reading a message](https://learn.microsoft.com/en-us/graph/api/message-get?view=graph-rest-1.0),
[creating a draft message](https://learn.microsoft.com/en-us/graph/api/user-post-messages?view=graph-rest-1.0),
[creating a reply draft](https://learn.microsoft.com/en-us/graph/api/message-createreply?view=graph-rest-1.0),
[creating a reply-all draft](https://learn.microsoft.com/en-us/graph/api/message-createreplyall?view=graph-rest-1.0),
[updating a draft's body](https://learn.microsoft.com/en-us/graph/api/message-update?view=graph-rest-1.0),
[listing mail folders](https://learn.microsoft.com/en-us/graph/api/user-list-mailfolders?view=graph-rest-1.0),
[creating a mail folder](https://learn.microsoft.com/en-us/graph/api/user-post-mailfolders?view=graph-rest-1.0),
[moving or archiving a message](https://learn.microsoft.com/en-us/graph/api/message-move?view=graph-rest-1.0),
[reading message attachments](https://learn.microsoft.com/en-us/graph/api/message-list-attachments?view=graph-rest-1.0),
[creating an event](https://learn.microsoft.com/en-us/graph/api/calendar-post-events?view=graph-rest-1.0),
[reading an event](https://learn.microsoft.com/en-us/graph/api/event-get?view=graph-rest-1.0),
[reading event attachments](https://learn.microsoft.com/en-us/graph/api/event-list-attachments?view=graph-rest-1.0),
[updating an event](https://learn.microsoft.com/en-us/graph/api/event-update?view=graph-rest-1.0),
[listing chats](https://learn.microsoft.com/en-us/graph/api/chat-list?view=graph-rest-1.0),
[listing chat messages](https://learn.microsoft.com/en-us/graph/api/chat-list-messages?view=graph-rest-1.0),
[sending to an existing chat](https://learn.microsoft.com/en-us/graph/api/chat-post-messages?view=graph-rest-1.0),
[listing drive children](https://learn.microsoft.com/en-us/graph/api/driveitem-list-children?view=graph-rest-1.0),
[searching a drive](https://learn.microsoft.com/en-us/graph/api/driveitem-search?view=graph-rest-1.0),
[reading a drive item](https://learn.microsoft.com/en-us/graph/api/driveitem-get?view=graph-rest-1.0),
[downloading file content](https://learn.microsoft.com/en-us/graph/api/driveitem-get-content?view=graph-rest-1.0),
[creating a folder](https://learn.microsoft.com/en-us/graph/api/driveitem-post-children?view=graph-rest-1.0),
[uploading or replacing file content](https://learn.microsoft.com/en-us/graph/api/driveitem-put-content?view=graph-rest-1.0),
and [renaming a drive item](https://learn.microsoft.com/en-us/graph/api/driveitem-update?view=graph-rest-1.0).

Inputs, result counts, date ranges, response bytes, strings, OAuth scopes, and request duration are
bounded. Collection results expose a `hasMore` boolean, and Graph pagination links are never
returned. Chat history also returns `nextCursor` (or `null` when history is exhausted); passing it
back as `cursor` for the same chat reads the next older page. The provider accepts a cursor only for
the chat it came from and rebuilds the request on the fixed Graph host, keeping only Graph's skip
token. Draft bodies and chat messages use plain text; draft file contents use base64 as
required by Microsoft Graph.

Mail search requests only identification fields, read state, the follow-up flag, previews, and
attachment presence; calendar view requests only identification fields, the signed-in user's
response, previews, and attachment presence. Both calendar read tools return that response as
`responseStatus` (`response` and `time`), and exact event reads add each attendee's `response`.
Exact message reads request a narrow field set and prefer a plain-text body. Both mail
tools return the Outlook follow-up flag as `flagStatus` (`notFlagged`, `flagged`, `complete`, or
`null` when Graph returns no recognized status). Graph currently leaves the flag out of `$search`
results, so keyword searches report `null`; listing the Inbox (no or blank `query`) and exact reads
report the flag. Every tool result uses an explicit, byte-bounded projection. A projected body's
`truncated` field reports provider truncation, while `previewIsPartial` is true for every non-null
Graph preview because the upstream preview is semantically partial. Unknown Graph fields and
server-provided continuation URLs are not included. Chat messages with no returned content use
`body: null`; oversized chat collections retain the leading projected messages that fit, set
`hasMore`, and return a `nextCursor` that resumes at the first omitted message.

Attachment list tools request metadata only so file bytes cannot make the list unusable; each file
also gets a `category` from its name and declared type. The single-attachment tools read metadata
first, then download a file's raw bytes (`$value`) only when it is at most 4 MiB and its name and type
do not already identify an executable. The file is then classified by name, declared type, and
content signature; any signal can only make the result more cautious, so a renamed executable or a
misleading type cannot make it readable:

- PDF and Word (DOCX) files return bounded extracted text in `content`. The Harness performs the
  extraction in a separate process with a time limit and a JavaScript heap cap (`extractDocumentText` on the
  invocation context); Harness builds without it get an explicit unsupported result.
- UTF-8 text files return bounded text. PNG, JPEG, GIF, WebP, BMP, TIFF, and HEIC/HEIF images of at most
  256 KiB keep the base64 `contentBytes` field, with the media type taken from the file's signature.
- Executables, scripts, macro or web content, archives, other Office formats, and unrecognized binary
  files return metadata, a `classification`, and a withheld or unsupported `content` result. Graph's
  base64 `contentBytes` is never forwarded for them. A script or web file's source is returned as
  inert text only when the caller sets `reviewSourceAsText`.

Failed, withheld, and unsupported results are marked `retryable: false` and tell the agent not to
improvise another way to read the file. Attached Outlook items return a fixed projection, and
reference attachments return metadata only. Attachment tools do not provide file-system delivery.

Mail reads include `mailbox`, which identifies the connected account from the Microsoft-issued
access token used for that request (accepted only for Microsoft Graph in the configured tenant), and
the connection status reports the same sign-in name as its account label. Every mail route is the
signed-in `/me` mailbox, so the label cannot describe another person's mailbox. A result that
finishes after the connection changes, including a refreshed token naming a different account, is
rejected instead of being attributed to the new account.

OneDrive item tools return a fixed metadata projection whose `webUrl` must be on a
`*.sharepoint.com` host. The content read tool accepts files of at most 256 KiB. It reads the item's
short-lived pre-authenticated download URL, validates that it is an HTTPS `*.sharepoint.com` URL,
downloads it without the Graph access token, and never returns the URL. Valid UTF-8 content that
fits the result ceiling is returned as text; anything else is returned as base64. Uploads accept at
most 4 MiB of decoded UTF-8 text or base64 content and return only an item receipt.

Version 1.1.1 removes the legacy raw-response compatibility field. Callers must use the normalized
top-level projection fields documented above.

## Provider entrypoint and configuration

The reviewed `dist/index.js` entrypoint exports the exact package `manifest` and a synchronous
`createIntegrationProvider({ secrets, configuration })` factory. Harness supplies only this
package's secret-store facade and configuration slice. The plugin accepts exactly a `clientId` and
`tenantId` string and rejects missing, extra, inherited, or malformed fields without echoing
configuration values.

The private Harness build input is one object keyed by selected package ID:

```text
TRITONAI_PLUGIN_CONFIGURATION_JSON={"microsoft-365":{"clientId":"11111111-1111-4111-8111-111111111111","tenantId":"22222222-2222-4222-8222-222222222222"}}
```

Do not put deployment configuration in runtime settings, logs, or the public composition proof.

## Sign-in

Connect opens Microsoft's own sign-in page in the browser; there is no code to copy. The provider
uses the OAuth authorization code flow with PKCE (S256) as a public client, with no client secret.
For each sign-in it listens on one free port on the loopback interface (`127.0.0.1`, and `::1`
when the system has IPv6) and asks Microsoft to redirect to `http://localhost:<port>/callback`.
The Entra app registration must list `http://localhost/callback` as a mobile and desktop redirect
URI; Entra ignores the port of a loopback redirect, so no per-port registration is needed.

The listener accepts only a `GET` to `/callback` with the `localhost:<port>` host header from a
loopback address, carrying this sign-in's random `state` and exactly one code or error. It answers
with a fixed page, stops listening after that answer, and also closes when the sign-in expires (10
minutes), is replaced by a newer Connect, or the provider disconnects or closes. The code is
redeemed once, inside Harness commit admission, together with its PKCE verifier and the same
redirect URI. Because the redirect lands on the computer running the provider, browser sign-in
needs the browser and the Harness server on the same computer.

## Secret and lifecycle behavior

The provider receives the Harness package-scoped Effect secret store and uses only suffix `oauth`.
It persists a versioned refresh credential and the fixed scopes selected through manifest
capabilities, never an access token. Credential version 3 also keeps the account verified from the
access token issued with that refresh token (tenant ID, object ID, sign-in name, display name) in the
same encrypted secret, so status can name the connected mailbox after a restart without a network
call. Status shows it only when its tenant matches the configured tenant. Version 1 and 2
credentials still work; their account stays unknown until the next successful refresh stores it.
Rolling back to an earlier plugin version (1.4.0 or earlier 1.5.0 builds) rejects a version 3
credential: status reports that the stored connection could not be verified, and the user must
disconnect and reconnect. Authorization-code redemption, refresh rotation, and disconnect
removal require Harness `beginCommit()` admission and use its commit-tail signal. Any admitted
uncertainty yields error status and zero capabilities until verified disconnect.

The provider never mutates credentials inside `invoke`. Immediately before invocation, the Harness
calls its generic `prepare()` lifecycle hook. The hook returns immediately when the in-memory access
token remains usable or no stored connection exists; otherwise refresh-token exchange, rotation,
and storage run through Harness commit admission. Harness capability availability is the authority
for tool disclosure and invocation. Every write invocation requires `writeApproved === true` and a
successful `beginCommit()` immediately before the fixed Graph mutation. The provider implements
`connect` and `disconnect` so Harness can recover or reset faulted write state.
