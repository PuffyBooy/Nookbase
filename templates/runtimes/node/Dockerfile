# Homelab-Zentrale runtime template: Node.js (M28). Rendered by the core, see README.md.
FROM node:22.20.0-bookworm-slim
WORKDIR /app
RUN corepack enable && mkdir -p /data && chown node:node /data /app
COPY --chown=node:node . .
USER node
RUN @@INSTALL@@
@@BUILD@@
ENV NODE_ENV=production PORT=@@PORT@@
EXPOSE @@PORT@@
CMD @@CMD@@
