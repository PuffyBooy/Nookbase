# Homelab-Zentrale runtime template: static site (M28). Rendered by the core, see README.md.
FROM caddy:2.10.2-alpine
ENV XDG_CONFIG_HOME=/tmp/config XDG_DATA_HOME=/tmp/data
COPY @@DIR@@ /srv
USER 10001
EXPOSE 8080
CMD ["caddy", "file-server", "--root", "/srv", "--listen", ":8080"]
