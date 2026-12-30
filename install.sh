#!/bin/sh
set -eu

fail() {
    printf '%s\n' "$*" >&2
    exit 1
}

case "$(uname -s)/$(uname -m)" in
    Linux/x86_64)   target=x86_64-unknown-linux-gnu ;;
    Darwin/x86_64)  target=x86_64-apple-darwin ;;
    Darwin/arm64)   target=aarch64-apple-darwin ;;
    *) fail 'Não há um binário do ninho para este sistema e arquitetura.' ;;
esac

repo=https://github.com/soaresfellipe/ninho
[ "$#" -le 1 ] || fail 'Uso: sh install.sh [vX.Y.Z]'
if [ "$#" -eq 0 ]; then
    latest=$(curl -fsSL -o /dev/null -w '%{url_effective}' "$repo/releases/latest")
    case "$latest" in
        "$repo/releases/tag/"*) tag=${latest##*/} ;;
        *) fail 'Nenhuma versão pública encontrada no GitHub Releases.' ;;
    esac
else
    case "$1" in
        v*) tag=$1 ;;
        *)  tag=v$1 ;;
    esac
fi
case "$tag" in
    *[!abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789.+-]*) fail 'Versão inválida.' ;;
esac
printf '%s\n' "$tag" | LC_ALL=C grep -Eq '^v[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$' ||
    fail 'Versão inválida. Informe uma tag no formato vX.Y.Z.'

bin=$HOME/.local/bin
mkdir -p "$bin"
stage=$(mktemp -d "$bin/.ninho.XXXXXXXX")
trap 'rm -rf "$stage"' EXIT
trap 'exit 1' HUP INT TERM
asset=ninho-$target.zip
base=$repo/releases/download/$tag
curl -fsSL "$base/SHA256SUMS" -o "$stage/SHA256SUMS"
expected=$(awk -v asset="$asset" '
    NF == 2 && ($2 == asset || $2 == "*" asset) { hash = $1; count++ }
    END { if (count == 1) print hash }
' "$stage/SHA256SUMS")
case "$expected" in
    *[!a-fA-F0-9]*) fail 'SHA256SUMS não contém um checksum válido para este binário.' ;;
esac
[ "${#expected}" -eq 64 ] || fail 'SHA256SUMS não contém um checksum único e válido para este binário.'

curl -fsSL "$base/$asset" -o "$stage/$asset"
if command -v sha256sum >/dev/null 2>&1; then
    actual=$(sha256sum < "$stage/$asset")
else
    actual=$(shasum -a 256 < "$stage/$asset")
fi
expected=$(printf '%s' "$expected" | tr 'A-F' 'a-f')
[ "${actual%% *}" = "$expected" ] || fail "Checksum SHA-256 não confere para $asset."

unzip -p "$stage/$asset" ninho > "$stage/ninho"
chmod 755 "$stage/ninho"
[ ! -d "$bin/ninho" ] || fail "$bin/ninho é um diretório, não um executável."
mv -f "$stage/ninho" "$bin/ninho"
printf 'Ninho %s instalado em %s.\n' "$tag" "$bin"
case ":$PATH:" in
    *":$bin:"*) ;;
    *) printf '%s\n' 'Adicione ~/.local/bin ao PATH no arquivo de inicialização do seu shell:' \
           'export PATH="$HOME/.local/bin:$PATH"' >&2 ;;
esac
