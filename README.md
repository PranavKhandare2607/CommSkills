# CommSkills

AI-powered communication skills platform (pnpm workspace monorepo).

## Local development

Ollama must be running on the host with a small instruct model. The default
config uses a tuned 1.5B model that is fast on CPU:

```bash
# 1. Install the local AI model (once, while Ollama is running)
pnpm install
pnpm run setup:local-model

# 2. Start the API, database, speech services and frontend
docker compose up -d --build
```

- Frontend: `http://localhost:3000`
- API: `http://localhost:8080`
- Sign in with `testuser@example.com` / `password123` (created automatically on
  a fresh database; set `SEED_DEMO_USER=false` to disable), or register your own
  account.

Check that everything is healthy with `curl http://localhost:8080/api/healthz`.
All three services (`llm`, `stt`, `tts`) should report `ok`.

## GitHub Pages deployment

The frontend is deployed to GitHub Pages by `.github/workflows/deploy-pages.yml`.
GitHub Pages is static hosting, so it cannot run the API, PostgreSQL, Ollama or
the speech services by itself. Instead, the Pages build points at whatever API
origin is stored in the `PUBLIC_API_URL` repository variable.

### Make the GitHub Pages link fully functional

Keep the local Docker stack running, then:

```bash
pnpm run host:pages
```

That script starts a Cloudflare quick tunnel to the local API, saves the public
HTTPS URL as `PUBLIC_API_URL`, and triggers a Pages rebuild. The hosted link then
has real sign-in, progress saving and AI features.

The quick-tunnel URL exists only while the Docker stack and the
`commskills-tunnel` container keep running. After a computer restart, rerun
`pnpm run host:pages` to refresh the URL and rebuild the site.

For an always-on deployment, host the API + PostgreSQL and an
OpenAI-compatible LLM on a cloud provider, set `PUBLIC_API_URL` to that API
origin (for example `https://commskills-api.onrender.com`), and run the Pages
workflow. `LLM_BASE_URL`, `LLM_API_KEY` and `LLM_CHAT_MODEL` let the API use any
OpenAI-compatible provider instead of local Ollama.

Run the full app locally:

```bash
pnpm run setup:local-model
docker compose up -d --build
```

Then open `http://localhost:3000` and sign in with `testuser@example.com` / `password123`.
