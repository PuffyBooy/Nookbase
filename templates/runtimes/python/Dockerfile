# Homelab-Zentrale runtime template: Python (M28). Rendered by the core, see README.md.
FROM python:3.12.12-slim-bookworm
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 PIP_DISABLE_PIP_VERSION_CHECK=1 PIP_ROOT_USER_ACTION=ignore PORT=@@PORT@@
WORKDIR /app
RUN useradd --uid 10001 --create-home --shell /usr/sbin/nologin app && mkdir -p /data && chown app:app /data
COPY --chown=app:app . .
RUN @@INSTALL@@
USER app
EXPOSE @@PORT@@
CMD @@CMD@@
