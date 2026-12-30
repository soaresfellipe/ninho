import functools
import hashlib
import http.server
import json
import os
from pathlib import Path
import platform
import shutil
import subprocess
import threading

tag = os.environ["GITHUB_REF_NAME"]
tmp = Path(os.environ["RUNNER_TEMP"])
root = tmp / "draft-assets"
system = (platform.system(), platform.machine())
target = {
    ("Linux", "x86_64"): "x86_64-unknown-linux-gnu",
    ("Darwin", "arm64"): "aarch64-apple-darwin",
}[system]
asset = f"ninho-{target}.zip"
shutil.copyfile(root / tag / asset, root / tag / (asset + ".2"))
corrupt = threading.Event()
redirect = threading.Event()
trusted_hop = threading.Event()
requests = []


class ReleaseHandler(http.server.SimpleHTTPRequestHandler):
    def reply(self, payload, content_type="application/octet-stream"):
        self.send_response(200)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def do_GET(self):
        requests.append(self.path)
        if self.path == "/releases/latest" or self.path == "/latest-api":
            self.reply(json.dumps({"tag_name": tag}).encode(), "application/json")
        elif self.path == f"/releases/download/{tag}/{asset}" and redirect.is_set():
            self.send_response(302)
            self.send_header("Location", "https://evil.invalid/ninho.zip")
            self.end_headers()
        elif self.path == f"/releases/download/{tag}/{asset}" and trusted_hop.is_set():
            host = self.headers.get("Host")
            self.send_response(302)
            self.send_header("Location", f"http://{host}/releases/download/{tag}/{asset}.2")
            self.end_headers()
        elif self.path == f"/releases/download/{tag}/{asset}" and corrupt.is_set():
            valid = (root / tag / asset).read_bytes()
            self.reply(bytes([valid[0] ^ 1]) + valid[1:])
        else:
            self.path = self.path.removeprefix("/releases/download")
            super().do_GET()


server = http.server.ThreadingHTTPServer(
    ("127.0.0.1", 0),
    functools.partial(ReleaseHandler, directory=root),
)
threading.Thread(target=server.serve_forever, daemon=True).start()
base = f"http://127.0.0.1:{server.server_port}"
home = tmp / "install-unix-home"
shim = tmp / "install-unix-tools"
shim.mkdir()
curl = shim / "curl"
curl.write_text(
    """#!/usr/bin/env python3
import os
import subprocess
import sys
github = "https://github.com/soaresfellipe/ninho"
api = "https://api.github.com/repos/soaresfellipe/ninho"
base = os.environ["TEST_RELEASE_BASE"]
args = sys.argv[1:]
if sum(arg.startswith(github + "/releases/") or arg.startswith(api + "/releases/") for arg in args) != 1:
    raise SystemExit(f"Unexpected curl arguments: {args}")
args = [
    arg.replace(api, base, 1).replace(github, base, 1) if arg.startswith((github, api)) else arg
    for arg in args
]
result = subprocess.run([os.environ["REAL_CURL"], *args], stdout=subprocess.PIPE)
sys.stdout.buffer.write(result.stdout.replace(base.encode(), github.encode()))
sys.exit(result.returncode)
""",
    encoding="utf-8",
)
curl.chmod(0o755)
env = os.environ | {
    "HOME": str(home),
    "CARGO_HOME": str(home / ".cargo"),
    "PATH": str(shim) + os.pathsep + os.environ["PATH"],
    "TEST_RELEASE_BASE": base,
    "REAL_CURL": shutil.which("curl"),
    "NO_PROXY": "127.0.0.1",
}


def run(*args, stdin=None, ok=True):
    result = subprocess.run(
        args, input=stdin, env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        text=True, encoding="utf-8",
    )
    print(result.stdout + result.stderr, end="")
    assert (result.returncode == 0) == ok, (args, result.returncode)
    return result


exe = home / ".local" / "bin" / "ninho"
assert not home.exists()
print(f"Runner: {system[0]} {system[1]}; arquivo: {asset}")
result = run("sh", stdin=Path("install.sh").read_text(encoding="utf-8"))
assert 'export PATH="$HOME/.local/bin:$PATH"' in result.stderr
assert exe.is_file() and os.access(exe, os.X_OK)
assert run(str(exe), "--version").stdout.strip() == f"ninho {tag[1:]}"
assert "/releases/latest" in requests
new_hash = hashlib.sha256(exe.read_bytes()).digest()

requests.clear()
exe.unlink()
run("sh", "install.sh", tag)
assert "/releases/latest" not in requests
assert hashlib.sha256(exe.read_bytes()).digest() == new_hash
print(f"Instalação com versão fixa {tag} em ~/.local/bin conferida.")

# Instalação via Cargo não pode ser sombreada pelo instalador.
cargo_bin = home / ".cargo" / "bin"
cargo_bin.mkdir(parents=True)
(cargo_bin / "ninho").write_text("#!/bin/sh\n", encoding="utf-8")
os.chmod(cargo_bin / "ninho", 0o755)
result = run("sh", "install.sh", tag, ok=False)
assert "cargo" in result.stderr.lower()
assert list(exe.parent.iterdir()) == [exe]
print("Instalação via Cargo detectada; recusada para não sombrear o binário.")
shutil.rmtree(home / ".cargo")

redirect.set()
result = run("sh", "install.sh", tag, ok=False)
assert "não confiável" in result.stderr
assert hashlib.sha256(exe.read_bytes()).digest() == new_hash
assert list(exe.parent.iterdir()) == [exe]
print("Redirecionamento para host não confiável recusado; executável intacto.")
redirect.clear()

# Salto confiável: o instalador adiciona a origem de teste à lista (só neste
# harness) e precisa seguir o 302 do loopback até o checksum conferir.
script = Path("install.sh")
texto = script.read_text(encoding="utf-8")
script.write_text(
    texto.replace(
        "https://github.com/*|",
        "https://github.com/*|http://127.0.0.1/*|http://127.0.0.1:*/*|",
        1,
    ),
    encoding="utf-8",
)
trusted_hop.set()
requests.clear()
run("sh", "install.sh", tag)
assert f"/releases/download/{tag}/{asset}" in requests
assert f"/releases/download/{tag}/{asset}.2" in requests
assert hashlib.sha256(exe.read_bytes()).digest() == new_hash
print("Redirecionamento confiável seguido; checksum e executável conferidos.")
trusted_hop.clear()
script.write_text(texto, encoding="utf-8")

corrupt.set()
result = run("sh", "install.sh", tag, ok=False)
assert "Checksum SHA-256 não confere" in result.stderr
assert hashlib.sha256(exe.read_bytes()).digest() == new_hash
assert list(exe.parent.iterdir()) == [exe]
print("ZIP corrompido recusado; executável anterior intacto.")
corrupt.clear()

if platform.system() == "Linux":
    source = Path("src/update.rs")
    text = source.read_text(encoding="utf-8")
    text = text.replace(
        "https://api.github.com/repos/soaresfellipe/ninho/releases/latest",
        base + "/latest-api",
    )
    text = text.replace(
        "https://github.com/soaresfellipe/ninho/releases/download",
        base + "/releases/download",
    )
    text = text.replace(
        '    "https://github.com",\n',
        '    "https://github.com",\n    "http://127.0.0.1",\n',
    )
    source.write_text(text, encoding="utf-8")
    for file in [Path("Cargo.toml"), Path("Cargo.lock")]:
        text = file.read_text(encoding="utf-8")
        file.write_text(text.replace(f'version = "{tag[1:]}"', 'version = "0.1.0"', 1), encoding="utf-8")
    subprocess.run(["cargo", "build", "--locked", "--release", "--bin", "ninho"], check=True)
    shutil.copyfile("target/release/ninho", exe)
    assert run(str(exe), "--version").stdout.strip() == "ninho 0.1.0"
    assert run(str(exe), "atualizar").stdout.strip() == f"Ninho atualizado: v0.1.0 → {tag}."
    assert run(str(exe), "--version").stdout.strip() == f"ninho {tag[1:]}"
    assert hashlib.sha256(exe.read_bytes()).digest() == new_hash
    assert list(exe.parent.iterdir()) == [exe]
    print("Executável novo com permissão de execução; troca sem arquivos residuais.")
