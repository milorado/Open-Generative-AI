# Deploying TomaClip to the VPS

Runbook for putting TomaClip at **https://tomaclip.com** on the
CloudPanel VPS (129.121.77.181, Ubuntu 24.04, 4 vCPU / 7.8 GB RAM), next to the
spine stack in `/opt/spine`. The image, container and `/opt/fal-studio` paths
keep the old working name `fal-studio`.

```
browser ──HTTPS──> CloudPanel nginx (tomaclip.com, Let's Encrypt; www -> apex)
                     │  deploy/nginx-vhost.conf, 900 s timeouts, /api never cached
                     ▼
               127.0.0.1:3100 ──> container fal-studio (node:24-alpine + ffmpeg)
                                   /opt/fal-studio/data  ->  /data  (SQLite, media, clipping jobs)
```

Files in this kit:

| File | What it is |
| --- | --- |
| `Dockerfile` | Multi-stage image: `npm ci`, builds the `studio` workspace package and `next build`, runtime with ffmpeg/ffprobe + caption fonts, non-root, `HEALTHCHECK` on `/api/health`, `DATA_DIR=/data`. |
| `docker-compose.yml` | Service `fal-studio` on `127.0.0.1:3100`, `env_file: .env`, `./data:/data`, 1.5 GB / 2 vCPU limits, log rotation. |
| `.dockerignore` | Keeps `.env*`, `data/`, `node_modules`, `.next`, `.git` out of the image. |
| `deploy/deploy.sh` | Run on the Mac: checks the server `.env`, rsyncs the code, builds and restarts on the VPS, waits for health. `--dry-run`, `--rollback`. |
| `deploy/rsync-exclude.txt` | What `deploy.sh` never copies (and so never deletes on the server). |
| `deploy/nginx-vhost.conf` | The CloudPanel vhost to paste in step 2. |
| `deploy/backup.sh` | Runs on the VPS: consistent SQLite snapshots + data tarball, rotation. |
| `deploy/.env.production.example` | Template for `/opt/fal-studio/.env`. |
| `app/api/health/route.js` | `GET /api/health` → `{ ok: true, version }`, public, spends nothing. |

**Who does what.** Steps marked **OWNER** need your accounts or a decision
(DNS, CloudPanel, secrets, the go-ahead to deploy). Live since 24 October
2026, first at studio.contentking.ca (no DNS record was ever added; that
CloudPanel site, user `studio`, is unused) and now at tomaclip.com.

---

## 1. DNS records (OWNER)

`tomaclip.com` and `tomaclip.ca` are registered with Network Solutions and use
Bluehost's nameservers (`dig NS tomaclip.com` → `ns1.bluehost.com`,
`ns2.bluehost.com`). In Bluehost: Domains → `tomaclip.com` → DNS → A records:

| Type | Host | Points to | TTL |
| --- | --- | --- | --- |
| A | `@` | `129.121.77.181` | default |
| A | `www` | `129.121.77.181` | default |

Do the same for `tomaclip.ca` (it redirects to `tomaclip.com`; see step 2).
If DNS is ever moved to Cloudflare, use **DNS only** (grey cloud): Cloudflare's
proxy cuts requests at 100 s (error 524), which would kill the 600 s
storyboard planner and long clipping requests, and it would get in the way of
the Let's Encrypt HTTP check.

Verify from the Mac before step 2 (can take a few minutes; a new `.ca` can take
a few hours to appear at the registry):

```bash
dig +short tomaclip.com www.tomaclip.com      # must print 129.121.77.181 twice
```

## 2. CloudPanel site + certificate (OWNER)

SSH in as root:

```bash
ssh -i ~/.ssh/id_ed25519_vps root@129.121.77.181
```

Create the reverse-proxy site. The site user is a CloudPanel/SFTP user you will
not normally use; generate its password and keep it in your password manager.

```bash
SITE_PW="$(openssl rand -base64 24 | tr -d '/+=')"; echo "site user password: $SITE_PW"
clpctl site:add:reverse-proxy --domainName=tomaclip.com \
  --reverseProxyUrl='http://127.0.0.1:3100' --siteUser=tomaclip --siteUserPassword="$SITE_PW"
clpctl lets-encrypt:install:certificate --domainName=tomaclip.com \
  --subjectAlternativeName=www.tomaclip.com
```

The same in the CloudPanel web UI (port 8443): **+ Add Site** → **Create a
Reverse Proxy** → Domain Name `tomaclip.com`, Reverse Proxy URL
`http://127.0.0.1:3100`, Site User `tomaclip`, Site User Password (generated) →
**Create**. Then open the site → **SSL/TLS** → **Actions** → **New Let's
Encrypt Certificate** → **Create and Install**.

Then replace the generated vhost with the kit's version (longer timeouts, no
caching of `/api`, 32 MB body cap, HSTS): CloudPanel → **Sites** →
`tomaclip.com` → **Vhost** → select all, paste the contents of
`deploy/nginx-vhost.conf` → **Save**. (Edit it in the panel, not in
`/etc/nginx/sites-enabled/`: CloudPanel regenerates those files from its
database. Installing a certificate does not re-render the file from a changed
template, so save the vhost in the panel after any template change.) The paths
in it assume site user `tomaclip`; if you chose another user, change
`/home/tomaclip/...` to match.

`tomaclip.ca`, once it resolves: **+ Add Site** → **Create a Static HTML Site**
for `tomaclip.ca`, add a Let's Encrypt certificate (with `www.tomaclip.ca`),
and replace its vhost with a `return 301 https://tomaclip.com$request_uri;`
server block, as `bedrockminds.com` does.

Check:

```bash
nginx -t
curl -sI https://tomaclip.com | head -1     # 502 Bad Gateway is expected until step 4
```

## 3. Secrets: `/opt/fal-studio/.env` (OWNER)

Generate the studio password on the Mac and save it in your password manager
(32 random letters and digits; no `$`, which Compose would treat as a variable):

```bash
openssl rand -base64 32 | tr -d '/+=' | cut -c1-32
```

Put the template on the server and fill it in:

```bash
# from the Mac, in the repo
ssh -i ~/.ssh/id_ed25519_vps root@129.121.77.181 'mkdir -p /opt/fal-studio'
scp -i ~/.ssh/id_ed25519_vps deploy/.env.production.example root@129.121.77.181:/opt/fal-studio/.env

# on the server
nano /opt/fal-studio/.env
chmod 600 /opt/fal-studio/.env
```

| Key | Needed | Value |
| --- | --- | --- |
| `FAL_KEY` | **yes** | fal.ai → Dashboard → Keys. |
| `STUDIO_PASSWORD` | **yes** | The password generated above. `deploy.sh` refuses to deploy if it is empty or under 12 characters. |
| `DAILY_SPEND_CAP_USD` | recommended | Default `25`. Most the studio may commit per UTC day across every backend (fal, Higgsfield, BytePlus, Replicate, Tripo) and every Claude call. |
| `MAX_REQUEST_USD` | recommended | Default `10`. Most one request may cost. |
| `SPEND_UNKNOWN_PRICE` | recommended | `allow` (default) or `block` for models the studio cannot price. |
| `NEXT_PUBLIC_STUDIO_NAME` | no | Header/login/tab name (default "TomaClip"), baked in at build time. With `--local-build` it comes from your Mac shell, not this file. |
| `ANTHROPIC_API_KEY` | no | Direct rewrite, storyboard planner, Clipping framing, QC review. |
| `HIGGSFIELD_API_KEY` + `HIGGSFIELD_SECRET` | no | Higgsfield backend; enabled only when both are set. |

The rest of the template (clipping limits, QC effort) can stay as it is.

## 4. Deploy (OWNER gives the go-ahead; runs from the Mac)

```bash
cd ~/Developer/open-generative-ai
deploy/deploy.sh --dry-run    # prints every remote step; changes nothing
deploy/deploy.sh
```

What it does: checks `/opt/fal-studio/.env` (refuses without `STUDIO_PASSWORD`
and `FAL_KEY`; values are never printed), rsyncs the repo to `/opt/fal-studio`
without `node_modules`, `.next`, `data/`, `.env*`, `.git`, creates
`/opt/fal-studio/data` owned by uid 1000 on the first run, tags the current
image `fal-studio:previous`, runs `docker compose build --pull && docker
compose up -d`, and waits up to 3 minutes for `/api/health` to report the
version just built. The first build downloads the base image and npm packages
(a few minutes); later builds reuse the npm cache.

It deploys the working tree as it is, including uncommitted changes (the
version then ends in `-dirty`). Commit first if you want a clean version.

## 5. Verify (OWNER, about 5 minutes)

- [ ] `curl -s https://tomaclip.com/api/health` → `{"ok":true,"version":"2.0.0+<sha>"}`
- [ ] `curl -sI http://tomaclip.com | head -3` → `301` to `https://`; `https://www.tomaclip.com` → `301` to `https://tomaclip.com`
- [ ] `curl -s https://tomaclip.com/api/spend` → `{"error":"Not signed in"}` (401): the gate is on
- [ ] On the server: `ss -ltnp | grep 3100` shows `127.0.0.1:3100` only
- [ ] On the server: `docker ps --filter name=fal-studio` shows `(healthy)`
- [ ] Browser: https://tomaclip.com redirects to `/login`; the password works; a wrong one is refused
- [ ] Image studio → model **FLUX Schnell** → any short prompt → Generate. An image appears (costs well under a cent)
- [ ] The image shows up in the library after a reload (it is copied to `/opt/fal-studio/data/media`)
- [ ] Optional, if `ANTHROPIC_API_KEY` is set: run a short Storyboard plan or a QC check on a clip

If something fails: `docker compose -f /opt/fal-studio/docker-compose.yml logs --tail 100`
and `/home/tomaclip/logs/nginx/error.log`.

## 6. Backups (OWNER: install the cron entry)

`deploy/backup.sh` (synced to `/opt/fal-studio/deploy/backup.sh`) snapshots
every SQLite database through the running container with `VACUUM INTO` (a
consistent copy, no downtime), tars it with the rest of `data/` (media,
clipping jobs) into `/opt/fal-studio-backups/fal-studio-data-<date>.tar.gz`
(mode 600), checks free space first, and keeps the newest N.

```bash
/opt/fal-studio/deploy/backup.sh --dry-run      # what it would back up
/opt/fal-studio/deploy/backup.sh                # full backup now, keep 7
/opt/fal-studio/deploy/backup.sh --db-only      # databases only (small)
```

Suggested schedule (server time is UTC; weave's backup runs at 07:30):

```bash
cat > /etc/cron.d/fal-studio-backup <<'EOF'
# fal-studio: full backup daily (keep 7), databases every 6 h (keep 28)
15 8 * * *    root  /opt/fal-studio/deploy/backup.sh --keep 7 >> /var/log/fal-studio-backup.log 2>&1
45 */6 * * *  root  /opt/fal-studio/deploy/backup.sh --db-only --keep 28 >> /var/log/fal-studio-backup.log 2>&1
EOF
```

These backups sit on the same disk as the data. For off-site copies, add
`/opt/fal-studio-backups` to CloudPanel's remote backup (rclone) or copy them
down now and then: `scp -i ~/.ssh/id_ed25519_vps 'root@129.121.77.181:/opt/fal-studio-backups/*-db.tar.gz' .`

**Restore from a backup:**

```bash
cd /opt/fal-studio
docker compose stop
mv data "data.before-restore-$(date +%F-%H%M)"
mkdir data && tar -xzf /opt/fal-studio-backups/fal-studio-data-YYYYmmdd-HHMMSS.tar.gz -C data
chown -R 1000:1000 data
docker compose start
```

(Restoring a `-db` archive restores only the databases: extract it over a copy
of the current `data/` instead of into an empty folder.)

---

## Operations

**Update.** `deploy/deploy.sh` again. Downtime is the few seconds while the
container is recreated; in-flight requests get 30 s to finish
(`stop_grace_period`). Running clipping jobs are interrupted by a restart, so
avoid deploying in the middle of one.

**Roll back.** `deploy/deploy.sh --rollback` re-tags `fal-studio:previous` as
`latest` and restarts on it (no rebuild). Only one step back is kept. The code
in `/opt/fal-studio` stays at the newer version; fix forward and redeploy, or
check out the older commit locally and run `deploy/deploy.sh`. Database
migrations, if a release adds any, are not rolled back.

**Logs.**

```bash
docker compose -f /opt/fal-studio/docker-compose.yml logs -f --tail 200   # app (rotated: 5 x 10 MB)
tail -f /home/tomaclip/logs/nginx/access.log /home/tomaclip/logs/nginx/error.log
docker stats fal-studio                                                   # live RAM / CPU
```

**Change a setting** in `.env`: edit it, then
`cd /opt/fal-studio && docker compose up -d` (recreates the container with the
new environment). A `NEXT_PUBLIC_STUDIO_NAME` change needs a rebuild:
`deploy/deploy.sh`.

**Restart / stop.** `cd /opt/fal-studio && docker compose restart` /
`docker compose stop`. The spine and weave stacks are separate Compose projects
and are not affected.

## Resources

Measured 2026-10-22 (read-only): 7.8 GB RAM, about 3.2 GB available, swap
already 2.7 GB of 6 GB in use. Biggest users: MariaDB (~1.1 GB, host), Twenty +
worker (~1 GB), Postiz (~420 MB), PHP-FPM pools, weave. Disk: 94 GB free of 193 GB.

- The container is capped at **1.5 GB RAM** (+0.5 GB swap) and **2 vCPUs**;
  Node's heap is capped at 1 GB inside that. Next itself idles at ~50-250 MB;
  the headroom is for ffmpeg during clipping and QC. `CLIPPING_CONCURRENCY=1`
  (default) keeps it to one clipping job at a time.
- The image build runs on the VPS and briefly needs extra RAM and CPU outside
  the container limit (npm install + `next build`). Deploy at a quiet time.
  If the box starts swapping hard, build somewhere else and `docker load` the
  image instead (open question below).
- `data/` grows with every generation copied into the library and every
  clipping job. Watch it: `du -sh /opt/fal-studio/data /opt/fal-studio-backups`.
  Full backups take roughly the size of `data/` each, times the number kept.
- Old images: each deploy keeps `latest` and `previous` and prunes this app's
  dangling images. Build cache: `docker builder prune --filter until=168h`
  now and then (the server already holds ~2.6 GB of build cache from other stacks).

## Security notes

- **Firewall unchanged.** UFW stays as it is (22, 80, 443 and CloudPanel's
  8443); no new port is opened. The app listens on `127.0.0.1:3100` only.
  This matters because Docker-published ports bypass UFW: never change the
  compose port to `3100:3000` without the `127.0.0.1:` prefix.
- **HTTPS only.** The vhost redirects HTTP to HTTPS and sends HSTS for this
  host. The session cookie is `Secure`, so the app does not work over plain HTTP.
- **One password guards everything** (and your fal/Anthropic/Higgsfield
  balances). Use the generated 32-character password; there is no per-IP rate
  limit beyond a 750 ms delay per wrong attempt. Sessions last 30 days;
  changing `STUDIO_PASSWORD` logs everyone out. For a second layer, CloudPanel
  can add HTTP basic auth or an IP allow-list to the site.
- **Secrets** live only in `/opt/fal-studio/.env` (mode 600). They are never
  synced (`deploy.sh` excludes every `.env*`), never in the image
  (`.dockerignore`), and never printed by the scripts.
- `/api/health` is the only API route open without a session; it returns the
  version and nothing else.
- The container runs as the unprivileged `node` user (uid 1000) with
  `no-new-privileges`. On the host, uid 1000 is the `ubuntu` user, so that
  account can read `/opt/fal-studio/data`.
- Never set `CLIPPING_ALLOW_PRIVATE_URLS` on the server: it would let Clipping
  fetch private addresses, and the host's MariaDB (`0.0.0.0:3306`) is reachable
  from containers through the Docker gateway.

## Costs

- **Hosting:** nothing new; it runs on the existing VPS.
- **Generation spend** is enforced by the app before anything is submitted:
  `DAILY_SPEND_CAP_USD` (default $25 per UTC day), `MAX_REQUEST_USD` (default
  $10 per request), `SPEND_UNKNOWN_PRICE` (`allow` or `block` unpriced models).
  Refusals come back as HTTP 402. Today's spend and the caps in force:
  `GET /api/spend` when signed in.
- Set a budget/usage alert in the fal dashboard and the Anthropic console as
  well, as a backstop outside the app.
- Claude calls (Direct, Storyboard, Clipping framing, QC review) bill to
  `ANTHROPIC_API_KEY`; QC defaults to low effort to stay cheap.

## Image notes

- **Base `node:24-alpine`.** Node 24 is required (Babel 8 needs 22.18+). The
  app has no native addons (the library uses Node's built-in `node:sqlite`;
  sharp and @next/swc have musl builds in the lockfile). Alpine's ffmpeg 8.1
  has everything the code uses (libx264, aac, libopus, libvpx, libmp3lame and
  the `ass`, `subtitles`, `loudnorm`, `ebur128` filters). The runtime adds
  fontconfig, Montserrat (the default caption font) and DejaVu, because
  libass finds caption fonts through fontconfig and the base image has none.
  If a future native dependency breaks on musl, switch `NODE_IMAGE` to
  `node:24-bookworm-slim` and `apk` to `apt-get`.
- **Runner contents:** `.next`, `public/`, `next.config.mjs`, `package.json`,
  the pruned production `node_modules`, and `packages/studio` (the old runner
  stage left the `node_modules/studio -> ../packages/studio` symlink dangling
  and dropped `next.config.mjs`). Started with `next start` under `tini`.
- **`output: 'standalone'` was tested** in a scratch build (not committed): it
  works with the workspace package (studio gets bundled), and the image drops
  from about 1.1 GB to 470 MB on disk. Turbopack warns that
  `lib/media/ffmpeg.js` does dynamic filesystem access, so the whole project is
  traced into the output (48 MB, harmless). Switching needs
  `output: 'standalone'` in `next.config.mjs` and a runner that copies
  `.next/standalone` + `.next/static` + `public` and runs `node server.js`.
  The current image deliberately does not depend on that config change.
- **Health:** `HEALTHCHECK` polls `/api/health` every 30 s (busybox `wget`);
  `docker ps` shows `(healthy)`.

## Open questions for the owner

1. DNS is on Cloudflare (nameservers above), not Bluehost as the notes say.
   Add the `studio` record there, as DNS only. Or is the zone meant to move?
2. Spend caps: keep the defaults ($25/day, $10/request, unpriced allowed), or
   tighter while it is new (for example $10/day and `SPEND_UNKNOWN_PRICE=block`)?
3. Building on the VPS uses its RAM and CPU for a few minutes per deploy. Fine,
   or would you rather build on the Mac (`docker buildx build --platform
   linux/amd64`, tested here and it works) and ship the image with
   `docker save | ssh ... docker load`?
4. Off-site backups: add `/opt/fal-studio-backups` to CloudPanel's rclone
   remote backup, or is a local copy enough for now?
5. Who else gets the password? Everyone shares one login, and spend is not
   tracked per person.
