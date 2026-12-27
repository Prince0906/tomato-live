# Tomato Live

Order dispatch and live tracking backend. Live API docs are at `/docs`.

## Run it

Needs Node 22 or newer, and Docker for Postgres and Redis.

```bash
git clone https://github.com/Prince0906/tomato-live.git
cd tomato-live
cp .env.example .env
docker compose up -d
npm install
npm run dev
```

Open http://localhost:3000/docs. Migrations run at startup.
