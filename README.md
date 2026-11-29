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
GitHub Pages is a **static preview only**: sign-in and AI features need the local API, so the hosted
page shows setup instructions and links to `http://localhost:3000`.

Run the full app locally:

```bash
pnpm run setup:local-model
docker compose up -d --build
```

Then open `http://localhost:3000` and sign in with `testuser@example.com` / `password123`.
