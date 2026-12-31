# syntax=docker/dockerfile:1
# ghostdev: Claude Code in your browser.
# Single image: ttyd + tmux + nginx + the ghostdev server, with Claude Code preinstalled.
ARG NODE_IMAGE=node:24-trixie-slim
FROM ${NODE_IMAGE}

ARG TTYD_VERSION=1.7.7
# Set to "false" to build a plain web terminal without the Claude Code CLI.
ARG INSTALL_CLAUDE=true
# Claude Code apt channel: "latest" or "stable" (about a week behind).
ARG CLAUDE_CHANNEL=latest
ENV DEBIAN_FRONTEND=noninteractive

RUN apt-get update \
    && apt-get install -y --no-install-recommends \
         nginx tmux bash ca-certificates curl gettext-base openssl tini procps git less \
    && rm -rf /var/lib/apt/lists/*

# ttyd static release binary, checked against the digest pinned in config/ttyd.sha256. A
# TTYD_VERSION without one is only checked against the release's own SHA256SUMS.
COPY config/ttyd.sha256 /tmp/ttyd.sha256
RUN set -eux; \
    case "$(dpkg --print-architecture)" in \
      amd64) asset=ttyd.x86_64 ;; \
      arm64) asset=ttyd.aarch64 ;; \
      *) echo "unsupported architecture" >&2; exit 1 ;; \
    esac; \
    url="https://github.com/tsl0922/ttyd/releases/download/${TTYD_VERSION}"; \
    cd /tmp; \
    curl -fsSLO "$url/$asset"; \
    pin="$(awk -v v="${TTYD_VERSION}" -v a="$asset" '$1 == v && $2 == a {print $3}' ttyd.sha256 | head -n 1)"; \
    if [ -n "$pin" ]; then \
      echo "$pin  $asset" | sha256sum -c -; \
    else \
      echo "warning: ttyd ${TTYD_VERSION} has no digest in config/ttyd.sha256; using the release's SHA256SUMS" >&2; \
      curl -fsSLO "$url/SHA256SUMS"; \
      grep " $asset\$" SHA256SUMS | sha256sum -c -; \
    fi; \
    install -m 0755 "$asset" /usr/local/bin/ttyd; \
    rm -f "$asset" SHA256SUMS ttyd.sha256; \
    ttyd --version

# Claude Code from Anthropic's signed apt repository: a system-wide binary that does not
# update itself, so rebuilding the image is how it gets updated.
RUN set -eu; \
    if [ "$INSTALL_CLAUDE" = "true" ]; then \
      apt-get update; \
      apt-get install -y --no-install-recommends gnupg; \
      install -d -m 0755 /etc/apt/keyrings; \
      curl -fsSL https://downloads.claude.ai/keys/claude-code.asc -o /etc/apt/keyrings/claude-code.asc; \
      gpg --show-keys --with-colons /etc/apt/keyrings/claude-code.asc \
        | grep -q '^fpr:::::::::31DDDE24DDFAB679F42D7BD2BAA929FF1A7ECACE:'; \
      echo "deb [signed-by=/etc/apt/keyrings/claude-code.asc] https://downloads.claude.ai/claude-code/apt/${CLAUDE_CHANNEL} ${CLAUDE_CHANNEL} main" \
        > /etc/apt/sources.list.d/claude-code.list; \
      apt-get update; \
      apt-get install -y --no-install-recommends claude-code; \
      apt-get purge -y --auto-remove gnupg; \
      rm -rf /var/lib/apt/lists/* /root/.gnupg; \
      claude --version; \
    fi

# Non-root runtime user. The node image already uses uid 1000 for "node".
RUN userdel -r node && useradd -m -s /bin/bash -u 1000 ghost

COPY web/                  /var/www/ghostdev/
COPY server/               /opt/ghostdev-server/
COPY telegram/             /opt/ghostdev-telegram/
# System-wide paths, so image upgrades reach users whose home is an existing volume.
COPY config/tmux.conf      /etc/tmux.conf
COPY config/bashrc.snippet /etc/ghostdev/bashrc.sh
COPY config/ghostdev-ttyd  /usr/local/bin/ghostdev-ttyd
COPY config/proxy-identity.sh /usr/local/share/ghostdev/proxy-identity.sh
# Command line helpers (status line wrapper, agent CLI).
COPY bin/                  /usr/local/bin/
# The plugins that come with ghostdev (docs/plugins.md).
COPY plugins/              /usr/local/share/ghostdev/plugins/
# What is new, for Settings, About.
COPY CHANGELOG.md          /usr/local/share/ghostdev/CHANGELOG.md
# The Claude Code skill for agents, when the tree has one (needs BuildKit, as Compose uses).
RUN --mount=type=bind,target=/ctx \
    if [ -d /ctx/agent-skill/ghostdev ]; then \
      mkdir -p /usr/local/share/ghostdev; \
      cp -r /ctx/agent-skill/ghostdev /usr/local/share/ghostdev/skill; \
      chmod -R a+rX /usr/local/share/ghostdev; \
    fi
COPY docker/nginx.conf.tmpl /etc/nginx/templates/ghostdev.conf.tmpl
COPY docker/nginx-preview.conf.tmpl /etc/nginx/templates/ghostdev-preview.conf.tmpl
COPY docker/entrypoint.sh  /usr/local/bin/ghostdev-entrypoint

# App files stay root-owned: sessions can read them but not modify them.
RUN chmod -R a+rX /var/www/ghostdev /opt/ghostdev-server /opt/ghostdev-telegram /etc/ghostdev /etc/tmux.conf /usr/local/share/ghostdev \
    && chmod 0755 /usr/local/bin/ghostdev* \
    && echo '. /etc/ghostdev/bashrc.sh' >> /home/ghost/.bashrc \
    && install -d -m 0700 -o ghost -g ghost /home/ghost/.ghostdev

USER ghost
WORKDIR /home/ghost
ENV LANG=C.UTF-8 TERM=xterm-256color GHOSTDEV_STATE_DIR=/home/ghost/.ghostdev
# 7690: previews, only when GHOSTDEV_PREVIEW_ORIGIN is set.
EXPOSE 7680 7690

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD curl -fsS http://127.0.0.1:7680/api/healthz || exit 1

ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/ghostdev-entrypoint"]
