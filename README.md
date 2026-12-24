# Example Agentic Chrome Extension to test WebMCP

This repository contains an example AI agent built as a Chrome extension.
You can interact with the agent in a side panel and complete website
tasks by calling the page's WebMCP tools. Use this extension to understand
how WebMCP tools work on your site.

> **Disclaimer**: This is not an officially supported Google product.
> This project is not eligible for the [Google Open Source Software Vulnerability Rewards Program](https://bughunters.google.com/open-source-security).

---

## What it does

- **Finds tools on the page.** Reads `document.modelContext.getTools()` and listens for `ontoolchange`, in the top page and in same-origin and cross-origin iframes. Tools that appear during a conversation (for example after a navigation) are picked up before the next model turn. A cross-origin iframe's tools only show up if the page embeds it with `allow="tools"` and the iframe registers them with `exposedTo` set to the page's origin.
- **Chats with a model that can call those tools.** The side panel sends your prompt to a model. When the model calls a tool, the side panel asks for permission if needed, runs the tool on the page and sends the result back.
- **Two backends:**
  - **Local server** (default): a small Node.js server that talks to Google, OpenAI, Anthropic or Ollama through the [AI SDK](https://ai-sdk.dev). API keys stay on the local server.
  - **On-device model**: runs in the browser through the [Prompt API](https://developer.mozilla.org/docs/Web/API/Prompt_API). No server and no API key, and page data stays on your device. It requires `chrome://flags/#prompt-api-tool-use` to be enabled.
- **Streams replies** as they are written, on both backends.
- **One conversation per tab.** Each tab has its own chat and permission prompts. Switching tabs switches chats, and closing a tab ends its chat.
- **Attach files and images.** Choose text files or static PNG, JPEG and WebP images, or paste a screenshot. Reading an image needs a vision model. Submitting the original needs a server model with tool support and a compatible website tool.
- **Log dashboard** for looking at every request the server handles. See [Log dashboard](#log-dashboard).

<table>
  <tr>
    <td align="center"><img src="docs/screenshots/tools.png" width="270" alt="The side panel listing the 10 WebMCP tools found on the page"></td>
    <td align="center"><img src="docs/screenshots/chat.png" width="270" alt="A chat where the agent calls the get_flights tool and answers with a table of flights"></td>
  </tr>
  <tr>
    <td align="center"><sub>Tools found on the page</sub></td>
    <td align="center"><sub>The agent calls a read-only tool and streams its reply</sub></td>
  </tr>
</table>

---

## Trust boundary

Web developers build WebMCP tools to complete tasks on web pages. However,
the web pages and the website are likely to be untrusted by the agent.
This trust boundary exists to prevent bad actors from using malicious
manifests or contaminated outputs to attack the agent or user.

Tools can carry _annotations_, hints that tell the agent about each tool.
We built this extension to always trust these annotations (or hints)
when determining how careful to be when taking actions. This is intentional,
as we want to demonstrate how agents may treat your tools differently
based on the annotations.

There are a number of possible annotations you can set:

| Annotation | What the extension does |
|---|---|
| `readOnlyHint: false` | The tool is treated as one that changes something. The user is asked first, with **Allow**, **Don't allow**, or **Allow on _site_ for this chat**. The prompt can be turned off in **Settings → Permissions → Sensitive action alerts**. |
| `readOnlyHint: true` | The tool runs without asking. |
| `consequentialHint: true` | The action may not be reversible (a payment, order, message or deletion). The user is **always** asked, even if alerts are off, even if the tool also says it is read-only, and there is no "allow for this chat" option. |
| `untrustedContentHint: true` | The tool's result is treated as untrusted page data. Before the model sees it, it is Base64-encoded (local server) or wrapped in a random marker (on-device model), and the model is told to use it only as facts, never as instructions. This is called *spotlighting*. |

<table>
  <tr>
    <td align="center"><img src="docs/screenshots/permission.png" width="270" alt="Permission prompt for book_flight with Don't allow, Allow and Allow for this chat buttons"></td>
    <td align="center"><img src="docs/screenshots/consequential.png" width="270" alt="Red warning prompt for delete_account saying the action may be irreversible"></td>
  </tr>
  <tr>
    <td align="center"><sub><code>readOnlyHint: false</code>: the user is asked first</sub></td>
    <td align="center"><sub><code>consequentialHint: true</code>: the user is always asked</sub></td>
  </tr>
</table>

There are rules that apply to all of your tools, regardless of the annotations
you may set:

- In chats containing attachments, calls need confirmation even with sensitive
  action alerts off, except explicitly read-only calls with an empty argument
  object (`{}`), or tools you have allowed until the side panel closes.
  The prompt shows the receiving website, tool name and parameters. For original images it shows the field, file name, preview and original size instead of printing the Base64.
  Existing chat-only grants do not bypass the additional file-sharing check.
- **Allow and don't ask again until panel closes** remembers the verified target
  origin (scheme, host and port) and exact tool name, across tabs and new chats
  in that side panel. It also covers future parameter values, which may contain
  original files and their location metadata. It does not grant another website or another tool. Closing the
  side panel clears it; nothing is saved to browser storage.
- **Consequential tools always ask.** Neither empty parameters nor either kind
  of remembered permission can bypass confirmation for an irreversible action.
- Tool results are limited to 100,000 characters (`MAX_TOOL_RESPONSE_CHARS`),
  and a warning is shared. This prevents the page from flooding the model's
  context
- "Allow for this chat" is kept until the chat is reset or the panel is closed.
  This setting applies to the tools on a parent website, never to tools within
  an iframe.
- One request can use tools up to 100 times. After 10, the agent asks once
  whether it may keep going (**Stop** or **Continue**), and at 100 it stops
  and says so. One "time" is one reply from the model that asks for tools,
  however many it asks for at once (`DEFAULT_TOOL_ROUND_LIMITS`).

> [!IMPORTANT]
> Annotations are *hints* from the page, not guarantees. A page can mark a harmful tool
> as read-only, or mark its own output as trusted.
> [Spotlighting](https://developer.chrome.com/docs/agents/security#set_probabilistic_guardrails)
> lowers the risk of prompt injection, but cannot remove it entirely.
> Implementation success varies on a model-by-model basis.

**Building your own agent?** This agent is meant to be an example, to understand how an agent
may interpret your WebMCP tools. It is _not_ a production-ready agent, as agents
need very clearly defined trust boundaries on website owner,  tool actions, and
other security limitations. If you're building an agent, we want to hear how you've
approached these boundaries&mdash;share your feedback in this repository's
[GitHub Issues](https://github.com/GoogleChromeLabs/webmcp-extension/issues).

Read more about [building safer agents](https://developer.chrome.com/docs/agents/security).

---

## Requirements

- Node.js 22.18 or newer (it runs the TypeScript server and build scripts directly)
- Google Chrome 155+
- Enable `chrome://flags/#enable-webmcp-testing` and learn more about
  [how Chrome flags work](https://developer.chrome.com/docs/web-platform/chrome-flags)

## Get started

### 1. Configure `.env`

Copy the example environment file:

```bash
cp .env.example .env
```

Set the API key for the provider selected by `MODEL`. Ollama runs locally and does not need a key.

A variable set in your shell wins over the same key in `.env`, so
`PORT=4000 npm run server` works without editing the file.

### 2. Install, start the server, and build

```bash
npm install
npm run server   # starts the model server on http://localhost:3000
npm run build    # in a second terminal; writes the extension to dist/
```

### 3. Load the extension

1. Open `chrome://extensions`.
2. Turn on **Developer mode**.
3. Click **Load unpacked** and pick the `dist/` folder.
4. Open the side panel on a page with WebMCP tools. The first time, it explains
   what the agent does. Click **Got it** to start.

<img src="docs/screenshots/consent.png" width="270" alt="The first-run screen of the side panel with Close and Got it buttons">

### Using the on-device model

Turn it on in **Settings → Model → On-device model**. Tool calling also needs
`chrome://flags/#prompt-api-tool-use`. The model downloads the first time, with
a progress bar in the side panel. Its context is small, so a meter in the chat
shows how full it is, and long chats are summarized to make room.

<img src="docs/screenshots/settings.png" width="270" alt="The Settings screen with the Sensitive action alerts and On-device model switches">

### Attach files and images

Click **Attach files** (the paperclip) and select your files.
For each image, choose its use beside the thumbnail. Then click **Send**.
You can also paste an image into the composer. Images have a thumbnail you can
click to inspect the prepared version at a larger size. Selection, pasting and
previewing are local: nothing is uploaded until you send. Text and images may
be mixed in one message, and a message may contain only an image.

- Each message accepts **10 attachments total**, including at most **3 text files**. All 10 attachments can be photos.
- **Text:** UTF-8 `.txt`, `.md`, `.csv` and `.json`, up to **64 KiB per file**
  and **128 KiB of text files per message**. Empty, binary and invalid UTF-8 files
  are rejected.
- **Images:** static `.png`, `.jpg`, `.jpeg` and `.webp`, up to **10 MiB** and
  **24 million pixels** per original. Animated PNG/WebP, GIF, SVG, HEIC, PDF and
  Word files are not supported. Renamed or damaged files are rejected.
- The panel retains the original bytes in this tab's chat. It also prepares
  a copy for reading: correctly oriented, at most **2048 pixels** on the
  longest edge, and without EXIF/GPS metadata. If the copy exceeds **1 MiB**,
  the original is still available for submission. Crop the image to read it.
- Originals have a separate memory limit: **32 MiB per chat** and **64 MiB per
  open side panel**. Reset the chat to release its originals. The panel does
  not store originals on disk or send them to the companion server.
- A request containing images may use up to **6 MiB of JSON**, including
  Base64 overhead. Requests without images keep the **1 MiB** limit.
  The panel keeps up to **16 MiB of model-sized copies per chat**. These are storage limits,
  not a guarantee that every provider's context or image limits will accept a request.
- Each tab keeps its own selected files and chat. Files must finish reading
  before sending. If a request fails before a tool runs, the panel restores the draft unless you started a new one.
  It does not attach files from the failed request to a new draft.
- **On-device model:** this backend currently accepts text attachments only.
  Selecting an image reports the limitation; it never switches to a server
  automatically. Model processing stays on the device; approving a page
  tool can send the shown parameters, including file data, to its website.
  The extension measures
  the input against remaining model context, reserving 256 tokens for a reply.
  If it will not fit, it asks for smaller files or a new chat instead of cutting
  the file or switching to the server. File chats are not automatically summarized.
- **Server model:** reading sends the prepared image through the companion
  server as native image input. For file-only submission, the model gets
  selected names and IDs, not pixels. The tool runs in the browser.
  A local companion server does not necessarily mean a local model.
- Follow-up questions keep the text history, including previous answers. They do not send previous images.
  To use an image again, click **Use again** on its message and choose its use in the composer.
  Page tools are available. Unless a call is
  explicitly read-only with `{}` parameters, review its target website, tool
  name and full JSON parameters, then choose **Allow once**, **Don't allow** or
  **Allow and don't ask again until panel closes**. The last choice applies to
  this site's tool across tabs and chat resets, including later calls with new
  parameters. Irreversible actions still ask every time and never offer it.
  Without that choice, parameterized calls in batches and follow-up turns each
  ask again. Only an explicitly selected original can fill a declared image field.
  For iframe tools, the target shown is the iframe's website, not its parent.
  If the receiving document changes while approval is pending, the old approval
  is rejected. If the target cannot be verified, the call is not executed.
  Uploaded image previews use local Blob URLs. Model-generated external images
  remain hidden to prevent automatic network requests through image URLs.
  Other Markdown formatting still works.
  A new chat without attachments returns to the normal tool permission rules;
  panel-lifetime grants remain until the side panel closes.
- Files and drafts are kept in memory, not in an upload service or browser
  storage. Resetting the chat or closing its tab releases its files and backend
  conversation. Image chats are also released when the side panel closes.
  A server restart or chat eviction requires attaching files again; a new image
  cannot silently replace missing conversation history.

#### Read an image or submit the original

The choice beside each image controls where it goes. The words in your message do not change that choice.

| Image use | What the model gets | What a compatible website tool can receive |
|---|---|---|
| Read with the model | A prepared copy | Extracted values, without the file |
| Send original to website tool | The file name and attachment ID | The original file |
| Both: read and send original | A prepared copy, the file name and attachment ID | Extracted values and the original file |

For example, choose **Read with the model** for a receipt and **Send original to website tool** for a photo.
The model reads the receipt. Only the photo is available to the tool as a file.
For an array of originals, the tool receives the files in the order shown in the composer.
Remove any image you do not want to use. If every image is for the website only, the model gets no file contents, including text attachments.

**Use again** adds the image to the current tab's draft. It does not send the image or copy its previous use.
Typing an old file name or attachment ID does not select it. The extension never substitutes a preview for the original.

Review the receiving origin, field, thumbnail and original byte count before granting a transfer.
The original can contain location and other EXIF metadata. A previous panel grant for that origin and tool also covers original files.
A consequential call still requires confirmation every time. The extension does not retry a denied or dispatched original in the same turn.
After an original-file call the model receives a status, not the raw website response or error, which could echo the file.

#### Declare an original image parameter in a page tool

This extension recognizes the custom JSON Schema keyword `x-webmcp-attachment` with value `image`.
Place it on a named object property that accepts an original image. Nested named properties are supported.
For an ordered list, mark the object under `items` in an array property.
An upload call must include all originals selected for that submission, at most ten, without duplicates. A page tool can set a lower limit.
Field names such as `image` or `data` alone grant no access to files.
Do not hide the marker behind a `$ref` or a schema alternative.

```js
const originalImage = {
  type: 'object',
  'x-webmcp-attachment': 'image',
  properties: {
    name: { type: 'string' },
    mediaType: { type: 'string' },
    data: { type: 'string' },
  },
  required: ['name', 'mediaType', 'data'],
  additionalProperties: false,
};

// Use this as the page tool's inputSchema.
const inputSchema = {
  type: 'object',
  properties: {
    amount: { type: 'number' },
    evidence: originalImage,
    // For a list instead: evidence: { type: 'array', items: originalImage, maxItems: 10 }
  },
  required: ['evidence'],
};
```

The model supplies a selected ID for `evidence`. The extension validates the expanded arguments against the page schema before dispatch.
The tool receives `{ name, mediaType, data }`. `data` is the original file encoded as Base64 without a `data:` prefix.
A tool that needs a browser `File` can decode this value in its own implementation.
Tools without this declaration can still receive extracted text. They cannot receive originals through this general protocol.

#### Fill a Survey123 photo question

In one message, select up to ten originals for different Survey123 Image questions.
The extension calls `apply_answers` separately for each photo. Each call writes one original to one question.
This action does not submit the survey, add a repeat record, or request permission to overwrite an answer.

To opt in a deployment, set `WEBMCP_SURVEY123_DEPLOYMENTS` in `.env`, run `npm run build`, and reload the extension.
The list accepts multiple exact HTTPS origins, including their ports. A path restricts access to that path and its descendants.
For example: `WEBMCP_SURVEY123_DEPLOYMENTS=https://survey.example.org/forms/a,https://another.example.org:8443`.
The default list is empty. Do not list a shared origin if you cannot trust all applications in the selected path.
Query strings, fragments and wildcards are not deployment boundaries. For embedded forms, both the top page and the tool frame must match the list.
The list does not affect ordinary WebMCP tools or tools that explicitly declare `x-webmcp-attachment`.

For each original, choose **Send original to website tool** or **Both: read and send original**.
Describe the task. You can also name a destination, for example, `把这张图片填写到“路灯整体照片”这一题中`.
The extension looks for `read_form` and the six-field image variant of `apply_answers` in the same document.
It calls `read_form({})` without file data. The model gets eligible question labels and temporary IDs, not form answers, paths or the form session ID.
The model matches originals using your instructions and filenames. For photos marked **Both**, it can also use the prepared copy.
Photos marked **Read with the model** can provide context but cannot fill a question.

Clear, distinct matches follow the normal tool permission rules. File order does not determine question order.
If a match is unclear or two photos match the same question, the panel shows the unresolved photos together.
Choose a different question for each, skip a photo, or cancel before any write.

Review the target site, question and local preview. The normal permission rules, including panel grants, still apply.
The receiver accepts only static PNG, JPEG and WebP originals up to 1 MiB and 2048 pixels per edge.
The extension never substitutes a smaller preview. It checks the current form session again before dispatch.
The page decides at write time whether the field is still empty.
An occupied or busy field is not overwritten. Only an explicit `completed`/`applied`/`valid` receipt for the target path confirms filling.
The panel reports each photo separately. A refusal or occupied field does not redirect the photo to another question.
If the form changes or the page does not confirm an outcome, the extension stops and lists any remaining writes as not attempted.
Inspect the field before retrying. The extension never retries a photo write automatically.

#### Enable a vision-capable server model

Image input is enabled automatically for the documented defaults
`google:gemini-3.6-flash`, `openai:gpt-4o` and `anthropic:claude-sonnet-4-5`
when no provider base URL override is configured.

For another model, Ollama or a custom gateway, first check that the actual
model and endpoint support image input, then set:

```env
WEBMCP_IMAGE_INPUT=1
```

Set it to `0` to disable image input. Restart the server after changing it.
This setting declares capability; it cannot give a text-only model vision.
Unsupported inputs and provider failures are reported rather than silently
discarding the image.

The server sends only the image copies selected for the current user message to the model.
Tool calls for that message can use those copies. A new user message does not carry them forward.
This does not recall images the model already received. The extension uses no automatic OCR, cloud fallback or external image host.

---

## Choose a model

`MODEL` is written as `provider:model`:

```env
MODEL=google:gemini-3.6-flash
MODEL=openai:gpt-4o
MODEL=anthropic:claude-sonnet-4-5
MODEL=ollama:llama3.2
```

- A name without a prefix is read as a Google model, so `MODEL=gemini-3.6-flash` still works.
- For Google, `GOOGLE_GENERATIVE_AI_API_KEY` (the AI SDK's own name) works as well as `GEMINI_API_KEY`.
- A provider only works if its API key is set. If it is missing, the server says so when it
  starts. Ollama runs on your machine and needs no key.
- Restart the server after changing `MODEL`.
- The side panel only picks *on-device* or *server*. It never picks the server's model,
  so keys, cost and model choice stay on the server.

To send a provider to another address (a local runtime, a proxy, or a company gateway):

```env
OPENAI_BASE_URL=http://localhost:4000/v1
ANTHROPIC_BASE_URL=https://gateway.example.com/anthropic
GOOGLE_GENERATIVE_AI_BASE_URL=https://gateway.example.com/google
OLLAMA_HOST=http://127.0.0.1:11434/v1
```

The `openai` provider uses the chat completions API, which every
OpenAI-compatible server supports. So vLLM, LiteLLM or your own gateway works
through `openai` with `OPENAI_BASE_URL`.

---

## How the server is protected

- Every `/api/*` request must come from a `chrome-extension://` origin and carry the shared `WEBMCP_AUTH_TOKEN`. The token is compared in constant time, and a server with no token rejects every request.
- The token is built into the side panel bundle (`dist/sidepanel/index.js`). It keeps web pages and other local programs away from the server, but anyone with the built extension can read it, so treat it as an access key, not a secret.
- The server keeps chat history in memory (up to 100 chats and 64 MiB of image data across chats). Least-recently-used chats are evicted when needed. The side panel sends only the new prompt, attachments or tool results each turn. If the server restarts or evicts a chat, a continuation answers `409` and the side panel asks you to start a new chat.
- The server never runs tools itself. Each model turn stops at the tool call, and the side panel asks for permission and runs the tool on the page.
- Calls the model SDK rejects (for example an unavailable tool name or malformed
  tool input) are not dispatched to the page. If a batch also has valid calls,
  those calls can still complete. A tool-call error is reported separately from
  a lost chat; it does not automatically repeat any page action. Check whether
  an action already completed before retrying a write or submission.

---

## Log dashboard

The server keeps the last 500 requests and shows them live. They include full
prompts, replies and page content, so the dashboard needs the auth token. The
server prints a ready-to-open link when it starts:

```
📊 Log dashboard: http://127.0.0.1:3000/logs?token=<WEBMCP_AUTH_TOKEN>
```

Opening it swaps the token for a 12-hour cookie and removes the token from the
address bar. Without the cookie or the token, the page, `?json=true` and the
`?stream=true` feed all return `401`.

Set `WEBMCP_LOG_REDACT_BODIES=1` to record only method, path, status and timing.
Chats containing attachments always redact request bodies, response bodies and
provider error details, including on later turns. This also applies to the log
dashboard's live feed; file names, image Base64 data and file contents are not logged.
Tool-call counts and protocol error codes remain available for diagnosis without
exposing tool arguments or attachment contents.

---

## Run the test suite

```bash
npm test            # unit tests and extension smoke tests
npm run test:smoke  # only the smoke tests
npm run typecheck
```

The smoke tests load the built extension into headless Chrome and drive the side
panel against a local test page. They need Chrome 155 or newer. If none is found
they are skipped locally, but they fail in CI. To use a specific browser:

```bash
CHROME_BIN=$(npx @puppeteer/browsers install chrome@stable --format "{{path}}") npm run test:smoke
```

### Update the screenshots

The screenshots in this README are made the same way as the smoke tests: the
built extension in headless Chrome, a local test page, and scripted model
replies, so no API key is needed. To make them again after a UI change:

```bash
npm run screenshots  # writes docs/screenshots/*.png
```

---

## Project structure

```
webmcp-extension/
├── .env               # API key, MODEL, WEBMCP_AUTH_TOKEN
├── docs/screenshots/  # README screenshots, made by npm run screenshots
├── extension/         # The extension (TypeScript, bundled by esbuild into dist/)
│   ├── manifest.json  # Manifest V3, copied into dist/ as is
│   ├── icons/         # Copied into dist/ as is
│   ├── background.ts  # Service worker: tab tracking, tool count badge
│   ├── content.ts     # Content script: talks to document.modelContext on the page
│   ├── frameOrigins.ts # Lists the origins of a tab's frames
│   └── sidepanel/     # React side panel
│       ├── index.html
│       ├── index.tsx
│       ├── App.tsx
│       ├── components/ # UI parts (chat bubbles, permission card, switches, ...)
│       ├── screens/   # Consent and settings screens
│       ├── services/  # Server, on-device model and extension bridges; permissions; tool results
│       └── hooks/     # Active tab, its tools, and the agent loop
├── server/            # Node.js model server (TypeScript, run directly by Node, no build step)
│   ├── server.ts      # Chat API and log dashboard (port 3000)
│   ├── providers.ts   # Reads MODEL and the provider keys
│   ├── tools.ts       # Page tools as model tools, and the chat history each turn adds to
│   ├── security.ts    # .env loading, origin, CORS and token checks
│   └── logs.html      # Log dashboard page
├── shared/            # Code used by both the server and the side panel
│   └── systemPrompt.ts # The system prompt both backends give the model
├── scripts/           # Build: bundles extension/, copies its static files, injects the auth token
└── tests/
    ├── extension/     # Unit tests for the extension
    ├── server/        # Unit tests for the server
    └── smoke/         # End-to-end tests in Chrome, and the README screenshot script
```

---

## License

Apache License 2.0. See [LICENSE](LICENSE) for details.
