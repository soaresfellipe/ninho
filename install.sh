#!/bin/sh
set -eu

fail() {
    printf '%s\n' "$*" >&2
    exit 1
}

# Origens confiáveis: HTTPS e um destes hosts em cada salto do baixar().
confiavel() {
    case "$1" in
        https://github.com/*|https://api.github.com/*|https://objects.githubusercontent.com/*|https://release-assets.githubusercontent.com/*) return 0 ;;
        *) return 1 ;;
    esac
}

# baixar URL DESTINO: segue no máximo cinco redirecionamentos, provando a
# origem confiável em cada salto antes da requisição seguinte.
baixar() {
    url=$1
    destino=$2
    salto=0
    while :; do
        salto=$((salto + 1))
        [ "$salto" -le 5 ] || fail 'Excesso de redirecionamentos.'
        confiavel "$url" || fail "Origem não confiável: $url"
        cabecalho=$(mktemp)
        codigo=$(curl -sS -o "$destino" -D "$cabecalho" -w '%{http_code}' "$url") ||
            { rm -f "$cabecalho"; return 1; }
        case "$codigo" in
            2*) rm -f "$cabecalho"; return 0 ;;
            301|302|303|307|308)
                location=$(awk 'tolower($1) == "location:" { sub(/\r$/, "", $2); print $2 }' "$cabecalho" | tail -n 1)
                rm -f "$cabecalho"
                [ -n "$location" ] || fail 'Redirecionamento sem cabeçalho Location.'
                url=$location
                ;;
            *) rm -f "$cabecalho"; return 1 ;;
        esac
    done
}

case "$(uname -s)/$(uname -m)" in
    Linux/x86_64)   target=x86_64-unknown-linux-gnu ;;
    Darwin/x86_64)  target=x86_64-apple-darwin ;;
    Darwin/arm64)   target=aarch64-apple-darwin ;;
    *) fail 'Não há um binário do ninho para este sistema e arquitetura.' ;;
esac

# Não sombreia um ninho gerenciado pelo Cargo.
cargo_bin=${CARGO_HOME:-$HOME/.cargo}/bin
if [ -x "$cargo_bin/ninho" ]; then
    fail 'Este ninho foi instalado pelo Cargo. Atualize com `cargo install --force --git https://github.com/soaresfellipe/ninho` ou, no clone atualizado, `cargo install --force --path .`.'
fi

repo=https://github.com/soaresfellipe/ninho
[ "$#" -le 1 ] || fail 'Uso: sh install.sh [vX.Y.Z]'
if [ "$#" -eq 0 ]; then
    corpo=$(mktemp)
    baixar "https://api.github.com/repos/soaresfellipe/ninho/releases/latest" "$corpo" ||
        fail 'Nenhuma versão pública encontrada no GitHub Releases.'
    tag=$(grep -o '"tag_name": *"[^"]*"' "$corpo" | head -n 1 | sed 's/.*: *"//;s/"$//')
    rm -f "$corpo"
    [ -n "$tag" ] || fail 'Nenhuma versão pública encontrada no GitHub Releases.'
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
baixar "$base/SHA256SUMS" "$stage/SHA256SUMS" || fail "Falha ao baixar o SHA256SUMS de $tag."
expected=$(awk -v asset="$asset" '
    NF == 2 && ($2 == asset || $2 == "*" asset) { hash = $1; count++ }
    END { if (count == 1) print hash }
' "$stage/SHA256SUMS")
case "$expected" in
    *[!a-fA-F0-9]*) fail 'SHA256SUMS não contém um checksum válido para este binário.' ;;
esac
[ "${#expected}" -eq 64 ] || fail 'SHA256SUMS não contém um checksum único e válido para este binário.'

baixar "$base/$asset" "$stage/$asset" || fail "Falha ao baixar $asset de $tag."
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
