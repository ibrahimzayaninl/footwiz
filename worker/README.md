# Smart answer check (Qdrant trial)

When a typed footballer isn't found by the game's own typo check, the game asks this
Cloudflare Worker. The Worker searches the player names in Qdrant by spelling and
sound, and answers:

- **accept**: clearly one player, so the game uses it ("Curtwa" read as Thibaut Courtois)
- **suggest**: probably this player, so the game asks "Did you mean Xavi?"
- **reject**: nothing close, so the game behaves as before

It is used in Perfect match and Grid, the two games where you type a footballer.
If the Worker is slow (over 1.5 s), down, or `SMART_URL` in `index.html` is empty,
the game works exactly as it did before.

The Qdrant key lives only in the Worker. Nothing secret goes in this repo or the page.

## Test results (offline, `node worker/test/eval.mjs`)

Test set: `data/answer-tests.json`, with 27 answers people meant and 20 names that
are *not* in the database (look-alikes such as "Messias", "Gavi", "Martinez").

| | Meant answers found | Wrong accepts |
|---|---|---|
| Typo check alone (today) | 23 of 27 | 1 ("Salas" read as Salah, already happens today) |
| Typo check + smart check | 27 of 27 (26 outright, "Chavi" as a suggestion) | 1 (the same "Salas") |

Look-alikes that aren't in the database never get accepted. 4 of 20 get a
"Did you mean" (Messias→Messi, Gavi→Xavi, Martinez→Emiliano Martínez, Theo Hernandez→Xavi),
and the player can just say no. The limits are tuned on this small set, so real
games are the true test. Add real mistakes to `answer-tests.json` as you see them.

Szczęsny, Kvaratskhelia and Ødegaard are not in the player database yet, so "Chesny",
"Kvara" and "Odegard" are correctly rejected for now.

## One-time setup (about 15 minutes, all in the browser)

### 1. Qdrant
1. In [cloud.qdrant.io](https://cloud.qdrant.io), open your free cluster.
2. Copy its **Cluster URL** (ends in `:6333`).
3. Under **API Keys**, create a key and copy it. Keep both for step 2. Don't paste them in chat.

### 2. Cloudflare Worker
1. In the Cloudflare dashboard: **Workers & Pages → Create → Create Worker**.
   Name it `footwiz-check`, then **Deploy**.
2. **Edit code**: replace everything with the contents of `worker/worker.js`, then **Deploy**.
3. **Settings → Variables and secrets → Add**:
   - `QDRANT_URL` (Secret): the cluster URL
   - `QDRANT_KEY` (Secret): the API key
   - `ADMIN_TOKEN` (Secret): any long random password you make up
   - `ALLOWED_ORIGINS` (Text): `https://ibrahimzayaninl.github.io`
   - `DATA_URL` (Text): `https://ibrahimzayaninl.github.io/footwiz/data/players.json`
4. **Settings → Trigger events → Add → Cron trigger**: `0 6 * * *` (daily).
   Free Qdrant clusters are suspended after a week with no use; this keeps it awake.
5. Copy the Worker's address, for example `https://footwiz-check.<your-name>.workers.dev`.

### 3. Load the players into Qdrant
Open this in a browser (your Worker address and your ADMIN_TOKEN):

    https://footwiz-check.<your-name>.workers.dev/admin/load?token=<ADMIN_TOKEN>

You should see `"ok": true` with about 350 points. Then check it against the test set:

    https://footwiz-check.<your-name>.workers.dev/admin/eval?token=<ADMIN_TOKEN>

Run `/admin/load` again whenever `players.json` changes.

### 4. Switch it on in the game
Set `SMART_URL` near the top of the player helpers in `index.html` to the Worker
address (no trailing slash). The Worker address is not secret.

## Later: meaning vectors
Set `DENSE_MODEL` (Text) to `intfloat/multilingual-e5-small` and run `/admin/load`
again. The Worker then also stores a meaning vector per name with Qdrant's free hosted
model, and `/admin/eval` shows its top matches next to the spelling result. They are
not used for decisions yet: we look at the eval first and only switch them on if they help.
