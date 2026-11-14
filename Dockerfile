# syntax=docker/dockerfile:1.7
#
# TomaClip production image. Build:  docker compose build   (see DEPLOY.md)
#
# Base: node:24-alpine. The app has no native Node addons today (Node 24's
# built-in node:sqlite needs none; sharp and @next/swc ship musl prebuilds that
# are in package-lock.json), and
# Alpine's ffmpeg package is ~5x smaller than Debian's with the same codecs we
# use (libx264, aac, libopus, libvpx, libmp3lame). The deps stage carries
# python3/make/g++ only so a future native dependency can fall back to
# node-gyp; none of that reaches the runtime image. If a native module ever
# fails on musl, switch NODE_IMAGE to node:24-bookworm-slim and apk -> apt.
#
# Not using `output: 'standalone'`: it would need next.config.mjs changes, and
# the app imports the `studio` workspace package (node_modules/studio ->
# ../packages/studio) plus spawns ffmpeg, so the runner keeps the full pruned
# node_modules and the workspace package instead. See DEPLOY.md, "Image notes".

ARG NODE_IMAGE=node:24-alpine

# ---------------------------------------------------------------------------
FROM ${NODE_IMAGE} AS base
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1

# ---------------------------------------------------------------------------
# Dependencies: only the manifests, so this layer is cached until they change.
FROM base AS deps
RUN apk add --no-cache libc6-compat python3 make g++
COPY package.json package-lock.json ./
COPY packages/studio/package.json ./packages/studio/
RUN --mount=type=cache,target=/root/.npm \
    npm ci --no-audit --no-fund

# ---------------------------------------------------------------------------
# Build: the studio workspace package (Babel + Tailwind -> packages/studio/dist),
# then the Next.js app. NEXT_PUBLIC_* values are inlined into the client bundle
# here, so the studio name is a build argument, not a runtime variable.
FROM deps AS builder
ARG NEXT_PUBLIC_STUDIO_NAME=TomaClip
ENV NEXT_PUBLIC_STUDIO_NAME=${NEXT_PUBLIC_STUDIO_NAME}
# 1 = show the BytePlus Seedream models in the Image Studio picker (inlined at build).
ARG NEXT_PUBLIC_HIGGSFIELD_MODELS=
ENV NEXT_PUBLIC_HIGGSFIELD_MODELS=${NEXT_PUBLIC_HIGGSFIELD_MODELS}
ARG NEXT_PUBLIC_BYTEPLUS_MODELS=
ENV NEXT_PUBLIC_BYTEPLUS_MODELS=${NEXT_PUBLIC_BYTEPLUS_MODELS}
COPY . .
RUN npm run build:packages \
 && npm run build \
 && npm prune --omit=dev --no-audit --no-fund \
 && rm -rf .next/cache

# ---------------------------------------------------------------------------
# Runtime: node + ffmpeg/ffprobe, non-root, data on a volume at /data.
# Fonts: Clipping burns captions with ffmpeg's `ass` filter (libass), which
# resolves CLIPPING_CAPTION_FONT (default "Montserrat") through fontconfig, and
# the base image has no fonts at all. DejaVu is the fallback for glyphs
# Montserrat lacks (Cyrillic/Greek extended, symbols).
FROM base AS runner
LABEL org.opencontainers.image.title="fal-studio" \
      org.opencontainers.image.description="TomaClip: self-hosted AI studio on fal.ai"
RUN apk add --no-cache ffmpeg tini fontconfig font-montserrat font-dejavu \
 && fc-cache -f \
 && ffmpeg -hide_banner -version | head -n 1 \
 && ffprobe -hide_banner -version | head -n 1 \
 && ffmpeg -hide_banner -filters 2>/dev/null | grep -qE ' (ass|loudnorm) ' \
 && fc-match Montserrat | grep -qi montserrat

ARG APP_COMMIT=unknown
ENV NODE_ENV=production \
    PORT=3000 \
    HOSTNAME=0.0.0.0 \
    DATA_DIR=/data \
    APP_COMMIT=${APP_COMMIT} \
    FFMPEG_PATH=/usr/bin/ffmpeg \
    FFPROBE_PATH=/usr/bin/ffprobe

# What `next start` needs: the build, public/, the config, the pruned
# node_modules and the workspace package its node_modules/studio symlink points
# at (the old runner stage left that symlink dangling).
COPY --from=builder /app/package.json /app/next.config.mjs ./
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/packages/studio ./packages/studio
COPY --from=builder /app/public ./public
COPY --from=builder --chown=node:node /app/.next ./.next

# /data holds the library database, copied media and clipping jobs. It is a
# bind mount in production (docker-compose.yml); the image only provides the
# mount point, owned by the `node` user (uid 1000) the server runs as.
RUN mkdir -p /data && chown node:node /data
VOLUME ["/data"]

USER node
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=40s --retries=3 \
    CMD wget -q -O /dev/null http://127.0.0.1:3000/api/health || exit 1

# tini as PID 1: forwards SIGTERM to Next and reaps ffmpeg/ffprobe children.
ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "node_modules/next/dist/bin/next", "start", "-p", "3000"]
