#!/bin/sh
# Xpod CLI one-line installer (POSIX sh).
# Downloads a single self-contained native `xpod` binary for macOS or Linux,
# verifies its SHA-256 checksum against SHA256SUMS.txt, and installs it into
# ${XPOD_INSTALL_DIR:-$HOME/.local/bin}/xpod (zero Node/Bun prerequisite).
#
# Usage:
#   curl -fsSL https://raw.githubusercontent.com/undefinedsco/xpod/main/scripts/install-xpod.sh | sh
#
# Optional environment overrides:
#   XPOD_RELEASE_TAG       GitHub release tag to install (default: xpod-cli-0.1.0-preview.10)
#   XPOD_INSTALL_DIR       Target bin directory (default: $HOME/.local/bin)
#   XPOD_INSTALL_BASE_URL  Override download base URL (e.g. local mirror or CI server)

set -eu

REPO="undefinedsco/xpod"
DEFAULT_RELEASE_TAG="xpod-cli-0.1.0-preview.10"
RELEASE_TAG="${XPOD_RELEASE_TAG:-$DEFAULT_RELEASE_TAG}"
INSTALL_DIR="${XPOD_INSTALL_DIR:-$HOME/.local/bin}"

say() {
  printf '%s\n' "$*"
}

fail() {
  printf 'xpod install error: %s\n' "$*" >&2
  exit 1
}

detect_os() {
  os="$(uname -s 2>/dev/null || true)"
  case "$os" in
    Darwin) printf 'darwin' ;;
    Linux) printf 'linux' ;;
    *) fail "Unsupported operating system: ${os:-unknown} (supported: macOS, Linux)" ;;
  esac
}

detect_arch() {
  os="$1"
  arch="$(uname -m 2>/dev/null || true)"
  case "$arch" in
    arm64|aarch64)
      printf 'arm64'
      ;;
    x86_64|amd64)
      # On macOS running under Rosetta 2, prefer native arm64 binary.
      if [ "$os" = "darwin" ] && command -v sysctl >/dev/null 2>&1; then
        if [ "$(sysctl -in sysctl.proc_translated 2>/dev/null || printf '0')" = "1" ]; then
          printf 'arm64'
          return
        fi
      fi
      printf 'x64'
      ;;
    *)
      fail "Unsupported CPU architecture: ${arch:-unknown} (supported: arm64, x64)"
      ;;
  esac
}

download() {
  url="$1"
  dest="$2"
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL --retry 3 --retry-delay 1 "$url" -o "$dest" \
      || curl -fsSL --http1.1 --retry 3 --retry-delay 1 "$url" -o "$dest"
  elif command -v wget >/dev/null 2>&1; then
    wget -qO "$dest" "$url"
  else
    fail "Neither curl nor wget is installed"
  fi
}

sha256_file() {
  file="$1"
  if command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$file" | awk '{print $1}'
  elif command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$file" | awk '{print $1}'
  elif command -v openssl >/dev/null 2>&1; then
    openssl dgst -sha256 "$file" | awk '{print $NF}'
  else
    fail "No SHA-256 verification tool found (need shasum, sha256sum, or openssl)"
  fi
}

main() {
  os="$(detect_os)"
  arch="$(detect_arch "$os")"
  asset="xpod-${os}-${arch}"

  if [ -n "${XPOD_INSTALL_BASE_URL:-}" ]; then
    base_url="${XPOD_INSTALL_BASE_URL%/}"
  else
    base_url="https://github.com/${REPO}/releases/download/${RELEASE_TAG}"
  fi

  tmp_dir="$(mktemp -d "${TMPDIR:-/tmp}/xpod-install.XXXXXX")"
  trap 'rm -rf "$tmp_dir"' EXIT INT TERM

  say "Downloading ${asset} from ${base_url}..."
  download "${base_url}/${asset}" "${tmp_dir}/${asset}" \
    || fail "Failed to download ${base_url}/${asset} (release ${RELEASE_TAG} may not exist or may lack ${asset}; no other version is tried)"
  download "${base_url}/SHA256SUMS.txt" "${tmp_dir}/SHA256SUMS.txt" || fail "Failed to download ${base_url}/SHA256SUMS.txt"

  expected="$(awk -v target="$asset" '$2 == target { print $1; exit }' "${tmp_dir}/SHA256SUMS.txt")"
  [ -n "$expected" ] || fail "SHA256SUMS.txt does not contain an entry for ${asset}"

  actual="$(sha256_file "${tmp_dir}/${asset}")"
  if [ "$actual" != "$expected" ]; then
    fail "SHA-256 mismatch for ${asset} (expected ${expected}, got ${actual})"
  fi
  say "Verified SHA-256 (${actual})"

  mkdir -p "$INSTALL_DIR"
  staged="${INSTALL_DIR}/.xpod.tmp.$$"
  cp "${tmp_dir}/${asset}" "$staged"
  chmod 0755 "$staged"
  if [ "$os" = "darwin" ] && command -v xattr >/dev/null 2>&1; then
    xattr -d com.apple.quarantine "$staged" >/dev/null 2>&1 || true
  fi
  mv -f "$staged" "${INSTALL_DIR}/xpod"

  installed_version="$("${INSTALL_DIR}/xpod" --version 2>/dev/null || true)"
  [ -n "$installed_version" ] || fail "Installed binary at ${INSTALL_DIR}/xpod failed to start"

  say ""
  say "Installed xpod ${installed_version} to ${INSTALL_DIR}/xpod"
  case ":${PATH:-}:" in
    *":${INSTALL_DIR}:"*) ;;
    *)
      shell_name="$(basename "${SHELL:-sh}" 2>/dev/null || printf 'sh')"
      case "$shell_name" in
        zsh)  rc_file="\$HOME/.zshrc" ;;
        bash) rc_file="\$HOME/.bashrc" ;;
        *)    rc_file="\$HOME/.profile" ;;
      esac
      say ""
      say "Add ${INSTALL_DIR} to your PATH (run once to persist):"
      say "  echo 'export PATH=\"${INSTALL_DIR}:\$PATH\"' >> ${rc_file} && export PATH=\"${INSTALL_DIR}:\$PATH\""
      ;;
  esac
  say ""
  say "Next steps:"
  say "  xpod login                 # Sign in to your Solid Pod (browser, device code, or password)"
  say "  xpod pod list              # Show your signed-in Pod"
  say "  xpod list                  # Browse files in your Pod root"
  say "  xpod start                 # Start local Xpod runtime on demand"
}

main "$@"
