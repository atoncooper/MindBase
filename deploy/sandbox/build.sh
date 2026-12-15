#!/usr/bin/env bash
# Build + smoke-test the hardened sandbox runtime image (app-go/app-sandbox/README.md).
#
#   ./deploy/sandbox/build.sh                 # build the default tag
#   ./deploy/sandbox/build.sh my/image:tag    # build a custom tag
#
# The image is local-only: app-sandbox uses default.yaml runtime.image (or a
# SANDBOX__RUNTIME__IMAGE override) and the OpenSandbox runtime creates sibling
# containers from it. This script never builds automatically (a running sandbox
# must not be replaced under a lease).
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
IMAGE="${1:-mindbase-sandbox-python:3.12-hardened}"

echo "[sandbox] building ${IMAGE} from deploy/sandbox/python-hardened.Dockerfile"
# Keep the locally cached base by default (air-gapped / slow Docker Hub); set
# SANDBOX_BUILD_PULL=1 in CI to refresh the base image explicitly.
PULL=""
if [ "${SANDBOX_BUILD_PULL:-0}" = "1" ]; then
  PULL="--pull"
fi
docker build \
  ${PULL} \
  -f "${ROOT}/deploy/sandbox/python-hardened.Dockerfile" \
  -t "${IMAGE}" \
  "${ROOT}/deploy/sandbox"

echo "[sandbox] verifying the installer is gone"
docker run --rm "${IMAGE}" sh -lc '
  set -e
  if command -v pip >/dev/null 2>&1; then
    echo "pip exists (shim expected)"; fi
  if python3 -m pip --version >/dev/null 2>&1; then echo "python -m pip must NOT work"; exit 1; fi
  if python3 -m ensurepip --version >/dev/null 2>&1; then echo "ensurepip must NOT work"; exit 1; fi
'

echo "[sandbox] verifying the pip shim blocks an install"
docker run --rm --tmpfs /workspace:rw,mode=1777 "${IMAGE}" sh -lc '
  set +e
  pip install requests >/tmp/pip.out 2>&1
  rc=$?
  echo "pip exit=${rc}"
  test "${rc}" -eq 1 || exit 1
  grep -q "runtime installs disabled" /tmp/pip.out || exit 1
  grep -q "pip install requests" /workspace/.sandbox/blocked-install.log || exit 1
  echo "blocked-install.log: $(cat /workspace/.sandbox/blocked-install.log)"
'

echo "[sandbox] OK -> ${IMAGE}"
echo "[sandbox] image=${IMAGE}; update app-go/app-sandbox/default.yaml runtime.image or override SANDBOX__RUNTIME__IMAGE if you changed the tag"
