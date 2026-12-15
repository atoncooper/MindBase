# syntax=docker/dockerfile:1
# =============================================================================
# mindbase-sandbox-python:3.12-hardened
# =============================================================================
# Runtime image for user sandboxes (smart sandbox, app-go/app-sandbox/README.md).
#
# Difference from stock python:3.12 — the image deliberately has NO installer:
#   * pip / setuptools / wheel removed from site-packages;
#   * the bundled ensurepip wheels removed (python -m ensurepip fails too);
#   * /usr/local/bin/pip and pip3 are shims: they append their argv to
#     /workspace/.sandbox/blocked-install.log and exit 1 (app-sandbox then
#     records the missing-dependency event for the admin console);
#   * site-packages is read-only (best effort);
#   * curl/wget removed so a downloaded get-pip.py cannot be fetched.
# Dependencies are provisioned ONLY by the admin one-click install (read-only
# package layer at /opt/sandbox-packages + PYTHONPATH). A small BASELINE
# scientific stack (numpy/pandas/matplotlib) is baked in at build time so common
# 2D data-visualization prompts work without a layer round-trip; the admin layer
# remains the way to add anything else.
#
# Build: deploy/sandbox/build.sh   (do NOT rebuild while sandboxes are running)
# =============================================================================
FROM python:3.12

LABEL app="mindbase-sandbox-python" \
      org.opencontainers.image.description="Hardened Python 3.12 code-execution sandbox (no runtime installs)" \
      sandbox.hardened="true"

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1 \
    PIP_NO_INDEX=1 \
    PIP_NO_INPUT=1

# ── 0. baseline scientific stack (baked in; NOT installed at runtime) ────────
# These are the packages the math/data prompts need most often. They are
# installed BEFORE pip is removed, with host-network speed at image-build time.
# Keep the list small: extra dependencies belong in the admin package layer.
ARG PIP_INDEX_URL=https://pypi.tuna.tsinghua.edu.cn/simple
RUN PIP_NO_INDEX=0 python3 -m pip install --no-cache-dir --only-binary=:all: \
        --index-url "$PIP_INDEX_URL" numpy pandas matplotlib

# ── 1. remove every installer from the interpreter ───────────────────────────
RUN set -eux; \
    python3 -m pip uninstall -y pip setuptools wheel >/dev/null 2>&1 || true; \
    rm -rf /usr/local/lib/python3.12/ensurepip; \
    find /usr/local/lib/python3.12 -maxdepth 2 -type d \
        \( -name 'pip' -o -name 'pip-*.dist-info' -o -name 'setuptools' -o -name 'setuptools-*.dist-info' \
           -o -name 'wheel' -o -name 'wheel-*.dist-info' -o -name '_distutils_hack' \) \
        -prune -exec rm -rf {} +; \
    rm -f /usr/local/bin/pip /usr/local/bin/pip3 /usr/local/bin/pip3.12; \
    rm -rf /root/.cache/pip

# ── 2. pip shim: log the attempt, then refuse ────────────────────────────────
RUN set -eux; \
    { \
      echo '#!/bin/sh'; \
      echo '# Hardened sandbox: runtime installs are disabled (admin-provisioned layer only).'; \
      echo 'log=/workspace/.sandbox/blocked-install.log'; \
      echo 'mkdir -p /workspace/.sandbox 2>/dev/null || true'; \
      echo 'printf "pip %s\n" "$*" >> "$log" 2>/dev/null || true'; \
      echo 'echo "runtime installs disabled: dependencies are admin-provisioned only (see /opt/sandbox-packages)" >&2'; \
      echo 'exit 1'; \
    } > /usr/local/bin/pip; \
    cp /usr/local/bin/pip /usr/local/bin/pip3; \
    cp /usr/local/bin/pip /usr/local/bin/pip3.12; \
    chmod 0755 /usr/local/bin/pip /usr/local/bin/pip3 /usr/local/bin/pip3.12

# ── 3. read-only site-packages + no download tools ───────────────────────────
RUN set -eux; \
    chmod -R a-w /usr/local/lib/python3.12/site-packages || true; \
    rm -f /usr/bin/curl /usr/local/bin/curl /usr/bin/wget /usr/local/bin/wget; \
    rm -rf /var/lib/apt/lists/*

# The package layer is mounted read-only at runtime; the mount point exists so
# a deployment without the layer still has a stable path.
RUN mkdir -p /opt/sandbox-packages /workspace && chmod 0755 /opt/sandbox-packages /workspace

WORKDIR /workspace

# OpenSandbox overrides the entrypoint per create request; this default keeps the
# image usable with a plain `docker run` for smoke tests.
CMD ["tail", "-f", "/dev/null"]
