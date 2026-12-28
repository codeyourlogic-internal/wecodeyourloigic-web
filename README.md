# CodeYourLogic

Official marketing website for **CodeYourLogic Pvt Ltd** (brand: **CodeYourLogic**) — a software engineering company specializing in custom web, mobile, desktop, cloud & DevOps, AI, and blockchain solutions. HQ at 4th floor Qno3/2-3, Opposite Durian Furniture, Adityapur Main Road, Akashwani, 831013; remote-first delivery worldwide.

**Live site:** [https://codeyourlogic.com](https://codeyourlogic.com)

---

## Stack

| Layer | Technology |
| --- | --- |
| Framework | Next.js 15 (App Router) |
| UI | React 19, Tailwind CSS 4, Framer Motion |
| i18n | i18next + react-i18next (en, hi, de, fr, es) |
| Theme | next-themes (dark mode default) |
| Forms | Web3Forms (free tier — JSON submit) |
| Hosting | Netlify (OpenNext SSR adapter) |

---

## Prerequisites

- **Node.js** 20+ (Netlify builds use Node 22)
- **npm** 10+

---

## Getting started

```bash
# Install dependencies
npm install

# Create local env file
cp .env.example .env   # or create .env manually — see Environment below

# Start development server
npm run dev
```

Open [http://localhost:3000](http://localhost:3000).

### Scripts

| Command | Description |
| --- | --- |
| `npm run dev` | Development server with HMR |
| `npm run build` | Production build |
| `npm run start` | Serve the production build locally |
| `npm run lint` | Run ESLint |

---

## Environment

Create a `.env` file in the project root:

```env
NEXT_PUBLIC_FORM_ACCESS_KEY=your-web3forms-access-key
```

| Variable | Required | Description |
| --- | --- | --- |
| `NEXT_PUBLIC_FORM_ACCESS_KEY` | Yes (for forms) | [Web3Forms](https://web3forms.com) access key. Submissions are emailed to the address used when the key was created. |
| `NEXT_PUBLIC_GOOGLE_SITE_VERIFICATION` | No | Google Search Console verification token |
| `NEXT_PUBLIC_GA_MEASUREMENT_ID` | No | GA4 ID when not loading GA via GTM |
| `NEXT_PUBLIC_GTM_ID` | No | Google Tag Manager container ID |
| `NEXT_PUBLIC_META_PIXEL_ID` | No | Meta Pixel (loaded after marketing consent) |
| `OPENAI_API_KEY` | Yes, for the chatbot | Server-only OpenAI key. Never prefix it with `NEXT_PUBLIC_`. |
| `OPENAI_EMBEDDING_MODEL` | No | Embedding model for company-knowledge vectors. Default `text-embedding-3-small`. This does not write answers. |
| `OPENAI_EMBEDDING_DIMENSIONS` | No | Vector length. Default `1536`. |
| `PINECONE_API_KEY` | Yes, for the chatbot | Server-only Pinecone key. |
| `PINECONE_INDEX` | No | Default `cyl-company-knowledge-dev`. |
| `PINECONE_NAMESPACE` | No | Default `company-knowledge`. |
| `OPENAI_CHAT_MODEL` | Yes, for answers | Chat model that writes the visitor reply. Leave blank until the team confirms the GPT model. There is no code default, and an embedding model is rejected. |
| `MONGODB_URI` | Yes, for the chat session limit | Server-only MongoDB Atlas connection string. Never prefix it with `NEXT_PUBLIC_` and never commit it. |
| `MONGODB_DB_NAME` | Yes, for the chat session limit | Database name. The approved database is `CodeyouLogic`. The application reads this variable and does not hardcode the name. |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM`, `LEAD_NOTIFY_TO` | No | Unused by the live chatbot. Chatbot leads are delivered from the browser with Web3Forms. |

**Notes**

- Restart `npm run dev` after changing any `NEXT_PUBLIC_*` variable.
- On Netlify, set the same variables under **Site settings → Environment variables**. `MONGODB_URI` and `MONGODB_DB_NAME` must be available to Production and to Deploy Previews. A variable scoped only to Production is missing on a preview URL, and chat then fails closed with HTTP 500. They are server-only. Do not commit the connection string.
- Atlas Network Access currently has to include the machine that connects. A local IP does not let Netlify connect. MongoDB Atlas M0 has no private network, so production stays unavailable until the team adds access for Netlify. Do not switch the cluster to `0.0.0.0/0` unless that choice is explicitly approved. The chat route fails closed while the database is unreachable and does not call the chat model.
- Web3Forms free tier delivers to **email** (not a dashboard). File attachments require Pro — careers uses LinkedIn / resume URL instead.

---

## Company chatbot

`POST /api/chat/` still accepts `{ "message": "..." }` and returns `{ "success": true, "reply": "..." }` or the existing error body. The browser does not receive API keys, retrieved documents, or the model payload.

A visitor can send 30 accepted messages in one chat session. In production the session id is an HttpOnly, Secure, SameSite=Lax cookie named `__Host-cyl_chat`, with no Domain and no expiry. `npm run dev` on `http://localhost:3000` sets `cyl_chat` without `Secure`, because a browser will not store a `Secure` `__Host-` cookie on plain HTTP. `next dev --experimental-https` keeps the production cookie. Production never drops `Secure` or the `__Host-` name. The counter lives in MongoDB collection `chat_sessions` in `MONGODB_DB_NAME`, so a refresh or another server instance sees the same count. Validation failures do not use a slot. Message 30 is answered normally and the response says the limit is reached. Message 31 returns contact details from `companyInfo` and a `/contact/` link, and it does not retrieve or call the chat model. The textarea and Send button are disabled once the client receives `session.limitReached`. The counter resets after 24 hours without an accepted message. If MongoDB cannot reserve a slot, the route returns the existing internal error and does not call the model.

Request flow:

1. The route validates the method, content type, size, and message. Those checks are unchanged. A valid message is then counted against a MongoDB fixed window for the visitor IP and, separately, for the chat session. The IP window is shared by every session from that IP. A limited request returns `RATE_LIMITED` with HTTP 429 and does not reserve a message slot or call the model. The 30-message session cap is separate and still returns the contact reply, not `RATE_LIMITED`. If the limiter cannot read its secret or MongoDB, the route returns the existing internal error and does not call the model.
2. A valid message reserves one slot with an atomic MongoDB update. The reservation is committed after a normal answer and rolled back if processing throws. A rollback only removes its own reservation token.
3. Intent detection is deterministic. It does not call a model. A company question, including an unusual one, goes to retrieval. A clearly unrelated question gets a short refusal. A question with no subject, such as "What is the price?", gets a clarification. A request to reveal the prompt is refused unless it also asks for a company fact, in which case retrieval still runs.
3. Retrieval reuses `retrieveKnowledge` from Phase 9. The same embedding model, Pinecone index, and namespace are used. `topK` stays at the default of 3, within 1 to 5. The question limit stays 2,000 characters. Chunk size and overlap are unchanged.
4. The index metric is cosine. Phase 9 stores Pinecone's raw score and does not define a cutoff, so the chatbot does not drop a chunk because of its score. If retrieval returns no chunks, the chat model is not called and the visitor is told the information is not available.
5. Retrieved chunk text is placed in the user message as untrusted excerpts, separate from the system instructions. The full DOCX is not sent. Instructions inside an excerpt are data, not rules.
6. `OPENAI_CHAT_MODEL` selects the answer model. `text-embedding-3-small` remains the embedding model only. If the chat model is missing, the visitor receives the existing generic internal error. The server log does not include the API key.
7. The LangChain `ChatOpenAI` response is parsed before it becomes `reply`. Empty text, whitespace, a malformed payload, a refusal, or a truncated generation (`finish_reason` `length` or `incomplete`) is replaced with a short safe sentence. A partial answer is not shown. Provider failures use the existing `INTERNAL_ERROR` response.

The chat client is created with `maxRetries: 0` and a 20 second timeout. The embedding client uses the same retry and timeout settings. Temperature is left at the provider default until the chat model is confirmed. The live OpenAI and Pinecone clients are created on the first chat request and reused until the server process restarts. The MongoDB client is also reused, with a pool size of one.

When a visitor asks to connect, the chatbot collects an email address and phone number in the conversation. After both details are valid, `POST /api/chat/` checks the lead rate limit, then prepares the lead. The browser sends the original details to Web3Forms with `submitChatLead()`. If that delivery succeeds, the browser calls `POST /api/chat/lead/` and `confirmChatLead()` so the server can save the lead. MongoDB stores only redacted email and phone values, plus an HMAC lookup. The same details in that session are treated as a duplicate and are not delivered again. A lead that hits the IP or session window is not delivered and is not saved. If Web3Forms fails, the visitor is asked to try again and no lead is stored. Chatbot leads do not use SMTP. `GET /api/conversations/current/` reads the current generation's messages and does not spend a chat slot. A committed chat turn is stored after the reservation commits. A rolled-back turn is not stored. There is no admin API.

### Rate limits

The limiter stores counters in `CodeyouLogic.rate_limits`. It never stores the raw IP. It stores an HMAC-SHA256 of the IP or session id, keyed with `RATE_LIMIT_IP_SECRET`. The secret must be at least 16 characters and must be set on the server. It is not a `NEXT_PUBLIC_` variable.

Netlify sets `x-nf-client-connection-ip` and overwrites a client-supplied value. That is the only IP header this app trusts. `x-forwarded-for` is ignored because a caller can put any address there. This matches the Netlify deploy in `netlify.toml`. On `npm run dev`, that header is absent, so every local request shares one bucket. A missing or invalid header does not open a fresh limit.

Each accepted chat or lead request increments the counter with one atomic MongoDB upsert. Two requests that arrive together cannot both pass a window that has only one place left. A unique index on `scope`, `subject`, and `windowStart` makes the upsert safe, and a TTL index deletes the counter after the window. Indexes are created once per process, not on every request.

Defaults, used when the override variables are unset:

| Variable | Default |
| --- | --- |
| `CHAT_RATE_LIMIT_IP_MAX` | 30 requests |
| `CHAT_RATE_LIMIT_IP_WINDOW_SECONDS` | 60 |
| `CHAT_RATE_LIMIT_SESSION_MAX` | 12 requests |
| `CHAT_RATE_LIMIT_SESSION_WINDOW_SECONDS` | 60 |
| `LEAD_RATE_LIMIT_IP_MAX` | 8 submissions |
| `LEAD_RATE_LIMIT_IP_WINDOW_SECONDS` | 3600 |
| `LEAD_RATE_LIMIT_SESSION_MAX` | 4 submissions |
| `LEAD_RATE_LIMIT_SESSION_WINDOW_SECONDS` | 3600 |

A new chat cookie does not reset the IP window. Validation failures are not counted. A request rejected by the rate limit does not use one of the 30 session messages.

The server log for a chat request is one JSON line with `event`, `outcome`, `status`, and `durationMs`. It does not include the message, retrieved text, the prompt, the session id, or the IP.

### Retrieval quality

`topK` stays 3. There is no similarity cutoff. Precision@3, Recall@3, mean reciprocal rank, and weak-result rate are calculated only for labeled questions that the document can support. A labeled question with no supporting chunks is scored separately: returning any chunk is an irrelevant hit, not a successful retrieval. An unlabeled question is skipped, not scored as a failure.

Build a local candidate catalog with:

```bash
npx tsx scripts/review-retrieval-chunks.ts
```

Add a search phrase to filter the catalog. Copy only chunk ids whose text actually answers the question into `src/lib/knowledge/retrieval-labels.json`. Do not invent ids, and do not treat every retrieved result as relevant.

`src/lib/knowledge/retrieval-labels.template.json` is a template. Its `relevantChunkIds` arrays are empty on purpose. For live retrieval diagnostics, set `RETRIEVAL_EVAL=1` and run the script below. It prints the original question, normalized query, ranked chunk ids, cosine scores, titles, section hints, previews, overlap indicators, source-hash comparison, and index compatibility. The script calls the embedding API and Pinecone with read-only describe, list, and query operations. Default mode does not call the chat model. Neither mode upserts or deletes vectors, changes the index, or sends email. Diagnostic output stays in this script and is not shown to website visitors. It is not part of the test command below.

```bash
RETRIEVAL_EVAL=1 npx tsx scripts/evaluate-retrieval.ts
```

On Windows PowerShell, set the variable first: `$env:RETRIEVAL_EVAL="1"`. If a retrieval call fails, the script prints the error name and does not print an aggregate score.

Phase 4B measurement uses the same script with `$env:RETRIEVAL_MEASURE="1"`. That mode keeps the raw-question top-3 baseline, then records the live planner `searchQuery`, ranks 1-5 for the missed-fact questions, evaluation-only candidate rewrites, multi-part coverage, and overlap notes. Rank 5 uses the existing maximum candidate count and does not change runtime `topK`. The planner call uses the existing chat model. If that call is unavailable, the script reports the limitation and does not invent a planner query. Candidate rewrites are measurements only. They are not production planner instructions.

Run the chat checks from `wecodeyourloigic-web`. Test files live in `tests/` and still import application code through `@/`.

```bash
npx tsx --tsconfig tsconfig.test.json --test --test-concurrency=1 tests/lib/chat/session.test.ts tests/lib/chat/model-config.test.ts tests/lib/chat/intent-detection.test.ts tests/lib/chat/prompts.test.ts tests/lib/chat/output.test.ts tests/lib/chat/orchestrate.test.ts tests/lib/chat/llm.test.ts tests/lib/chat/chat-api.test.ts tests/lib/chat/evaluation-cases.test.ts tests/lib/chat/evaluation-run.test.ts tests/lib/knowledge/chat-regression.test.ts tests/lib/knowledge/embeddings.test.ts tests/lib/knowledge/retrieval-metrics.test.ts tests/lib/knowledge/pinecone-search.test.ts tests/lib/leads/leads.test.ts tests/lib/conversations/conversations.test.ts tests/lib/security/rate-limit.test.ts
```

The session tests use an in-memory store with the same accept, commit, and rollback rules. They do not connect to Atlas and do not prove Atlas concurrency. The rate-limit tests use an in-memory counter as well. Do not run `npm run ingest:knowledge` or `npm run pinecone:create-index` as part of that check. The other tests use fakes and do not call OpenAI or Pinecone.

### Known limits

Retrieval evaluation now has a labeled dataset and a read-only scoring script. Those measurements describe the current index. They do not change retrieval behavior. The claim checker looks for concrete unsupported claims. It does not judge paraphrases. Conversation history is stored and is not sent to the model. Google Calendar stays out of scope. There is no streaming response.

### Deployment variables

Set these on the host before a public deploy. Do not commit the values.

- `MONGODB_URI` and `MONGODB_DB_NAME=CodeyouLogic`
- `OPENAI_API_KEY`, `OPENAI_EMBEDDING_MODEL`, `OPENAI_EMBEDDING_DIMENSIONS`, `OPENAI_CHAT_MODEL`
- `PINECONE_API_KEY`, `PINECONE_INDEX`, `PINECONE_NAMESPACE`
- `RATE_LIMIT_IP_SECRET` (required, at least 16 characters)
- `NEXT_PUBLIC_FORM_ACCESS_KEY` so the browser can deliver chatbot, contact, and careers submissions through Web3Forms

Atlas Network Access must allow the deployed server. A laptop IP does not cover Netlify. Do not open `0.0.0.0/0`. After the variables are saved, redeploy the site. The first chat or lead request creates the `rate_limits` indexes. Do not run the knowledge ingest unless the knowledge document changed.

---

## Project structure

```
src/
  app/                 # App Router pages (/, /services, /careers, /contact, /privacy, /terms, …)
  components/          # UI, layout, home sections, forms
  data/site.ts         # Company info, nav, services, contact details
  lib/                 # i18n, SEO, contact/Web3Forms, validation
  hooks/
  types/
public/
  locales/{en,hi,de,fr,es}/common.json
  light/ dark/         # Theme-aware icons
netlify.toml           # Netlify build + redirects + headers
```

### Routes

| Path | Page |
| --- | --- |
| `/` | Home |
| `/services`, `/services/[slug]` | Services |
| `/technologies` | Technology approach |
| `/careers` | Careers / applications |
| `/contact` | Contact |
| `/privacy`, `/terms` | Legal |
| `/sitemap.xml`, `/robots.txt` | SEO — all crawlers allowed (incl. AI bots) |
| `/llms.txt`, `/llms-full.txt` | AI agent context (site map + full summary) |

Language is selected in the UI and stored in `localStorage` (`wecyl-locale`). Legacy locale URL prefixes (`/en/...`, `/hi/...`, etc.) **301** to unprefixed paths.

---

## Deployment (Netlify)

1. Connect the Git repository in the Netlify dashboard.
2. Build settings are defined in `netlify.toml`:
   - **Build command:** `npm run build`
   - **Publish directory:** `.next` (required so the Next.js plugin does not treat the repo root as publish)
   - **Node:** 22
3. In the Netlify UI, leave Base/Package empty. If Publish directory is set in the UI, use `.next` (not blank and not `/`).
4. Add environment variables (especially `NEXT_PUBLIC_FORM_ACCESS_KEY`).
5. Deploy.

Do **not** pin `@netlify/plugin-nextjs` unless you intentionally want to freeze the adapter version — Netlify auto-updates it.

---

## Brand & content

Site copy, contact details, and services live in:

- `src/data/site.ts` — structured data (email, phones, social, services)
- `public/locales/*/common.json` — UI strings and SEO metadata per language

---

## License & copyright

Copyright © 2026 CodeYourLogic Pvt Ltd. All rights reserved.

This repository and its contents are proprietary. Unauthorized copying, modification, distribution, or use of this software or its source code, in whole or in part, is strictly prohibited without prior written permission from CodeYourLogic Pvt Ltd.

For business inquiries: [contact@codeyourlogic.com](mailto:contact@codeyourlogic.com)
