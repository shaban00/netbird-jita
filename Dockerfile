FROM node:26-trixie-slim AS build

WORKDIR /app

# Node 25+ no longer ships corepack, so pnpm comes from npm (the version in package.json "packageManager").
RUN npm install -g pnpm@12.23.0

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile

COPY . .
RUN pnpm run build \
  && pnpm prune --prod

# Prepared here because the runtime image has no shell: the database directory, owned by the runtime user, and the
# `netbird-jita` CLI as a Node script (not a shell script).
RUN mkdir -p /out/data \
  && printf '#!/nodejs/bin/node\nrequire("/app/dist/cli.js");\n' > /out/netbird-jita \
  && chmod 755 /out/netbird-jita

# Runtime: distroless Node, i.e. only Node and the libraries it needs. No shell, no npm, no package manager, and none
# of the OS tools that the slim image carries (and that vulnerability scanners keep flagging).
FROM gcr.io/distroless/nodejs26-debian13 AS runtime

WORKDIR /app

ENV NODE_ENV=production
# So `node` works in `docker compose exec` too (distroless keeps it in /nodejs/bin).
ENV PATH=/nodejs/bin:/usr/local/bin:/usr/bin:/bin

COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/package.json ./package.json
COPY --from=build /app/dist ./dist
COPY --from=build /out/netbird-jita /usr/local/bin/netbird-jita
COPY --from=build --chown=1000:1000 /out/data /data

VOLUME ["/data"]

# The same unprivileged user ID as before (1000), so existing database volumes keep working.
USER 1000:1000

CMD ["dist/index.js"]
