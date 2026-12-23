#!/bin/sh
set -eu

BIN_DIR="${HOME}/.local/bin"
BGREP_VERSION=0.1.7
BFD_VERSION=0.1.2
tmp_dir=$(mktemp -d)
fd_tmp="$BIN_DIR/.fd.$$"
cleanup() {
  rm -rf "$tmp_dir"
  rm -f "$fd_tmp"
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM

mkdir -p "$BIN_DIR"

curl --proto '=https' --tlsv1.2 -fsSL https://blood-lang.org/install-bgrep.sh -o "$tmp_dir/install-bgrep.sh"
BGREP_INSTALL_DIR="$BIN_DIR" BGREP_VERSION="$BGREP_VERSION" sh "$tmp_dir/install-bgrep.sh"
curl --proto '=https' --tlsv1.2 -fsSL https://blood-lang.org/install-bfd.sh -o "$tmp_dir/install-bfd.sh"
BFD_INSTALL_DIR="$BIN_DIR" BFD_VERSION="$BFD_VERSION" sh "$tmp_dir/install-bfd.sh"

ln -sfn bgrep "$BIN_DIR/rg"

cat > "$fd_tmp" <<'EOF'
#!/bin/sh
set -eu
bin_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
count=$#
index=0
while [ "$index" -lt "$count" ]; do
  arg=$1
  shift
  index=$((index + 1))
  if [ "$arg" != "--no-require-git" ]; then
    set -- "$@" "$arg"
  fi
done
exec "$bin_dir/bfd" "$@"
EOF
chmod 0755 "$fd_tmp"
mv -f "$fd_tmp" "$BIN_DIR/fd"

"$BIN_DIR/rg" --version
"$BIN_DIR/fd" --version
