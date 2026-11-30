# Homelab-Zentrale runtime template: static site built with Node (M28). Rendered by the core, see README.md.
FROM node:22.20.0-bookworm-slim AS build
WORKDIR /app
RUN corepack enable && chown node:node /app
COPY --chown=node:node . .
USER node
RUN @@INSTALL@@
RUN @@BUILD@@

FROM caddy:2.10.2-alpine
ENV XDG_CONFIG_HOME=/tmp/config XDG_DATA_HOME=/tmp/data
COPY --from=build /app/@@DIR@@ /srv
USER 10001
EXPOSE 8080
CMD ["caddy", "file-server", "--root", "/srv", "--listen", ":8080"]
