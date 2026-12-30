import functools
import hashlib
import http.server
import json
import os
from pathlib import Path
import shutil
import subprocess
import threading
import zipfile

tag = os.environ["GITHUB_REF_NAME"]
tmp = Path(os.environ["RUNNER_TEMP"])
root = tmp / "draft-assets"
assets = root / tag
expected = {
    "ninho-x86_64-pc-windows-msvc.zip": "ninho.exe",
    "ninho-x86_64-unknown-linux-gnu.zip": "ninho",
    "ninho-x86_64-apple-darwin.zip": "ninho",
    "ninho-aarch64-apple-darwin.zip": "ninho",
}
assert {item.name for item in assets.iterdir()} == {*expected, "SHA256SUMS"}
checksums = [line.split() for line in (assets / "SHA256SUMS").read_text().splitlines()]
assert len(checksums) == 4
assert {name for _, name in checksums} == expected.keys()
for digest, name in checksums:
    assert hashlib.sha256((assets / name).read_bytes()).hexdigest() == digest
    with zipfile.ZipFile(assets / name) as archive:
        assert archive.namelist() == [expected[name]]
        assert archive.testzip() is None
    print(f"{name}: SHA-256 OK")

windows_zip = "ninho-x86_64-pc-windows-msvc.zip"
shutil.copyfile(assets / windows_zip, assets / (windows_zip + ".2"))

class ReleaseHandler(http.server.SimpleHTTPRequestHandler):
    def reply(self, payload, content_type="application/octet-stream"):
        self.send_response(200)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def do_GET(self):
        if self.path == "/latest":
            self.reply(json.dumps({"tag_name": tag}).encode(), "application/json")
        elif self.path == f"/{tag}/untrusted":
            self.send_response(302)
            self.send_header("Location", "https://evil.invalid/ninho.zip")
            self.end_headers()
        elif self.path == f"/{tag}/hop1":
            self.send_response(302)
            self.send_header(
                "Location",
                f"https://github.com/soaresfellipe/ninho/releases/download/{tag}/{windows_zip}.2",
            )
            self.end_headers()
        else:
            super().do_GET()


server = http.server.ThreadingHTTPServer(
    ("127.0.0.1", 0),
    functools.partial(ReleaseHandler, directory=root),
)
threading.Thread(target=server.serve_forever, daemon=True).start()
base = f"http://127.0.0.1:{server.server_port}"
os.environ["TEST_RELEASE_BASE"] = base
os.environ["LOCALAPPDATA"] = str(tmp / "clean-install")
os.environ["NO_PROXY"] = "127.0.0.1"

def run(*args):
    result = subprocess.run(args, check=True, stdout=subprocess.PIPE, text=True, encoding="utf-8")
    print(result.stdout, end="")
    return result.stdout.strip()

run("pwsh", "-NoProfile", "-File", ".github/test-install.ps1")
exe = Path(os.environ["LOCALAPPDATA"]) / "ninho/bin/ninho.exe"
new_hash = hashlib.sha256(exe.read_bytes()).digest()
assert run(str(exe), "--version") == f"ninho {tag[1:]}"

# Only the test binary points at the loopback server, which serves the real
# draft assets. GitHub's public "latest" endpoint doesn't return drafts, and
# the loopback origin is added to the updater's allowlist below.
source = Path("src/update.rs")
text = source.read_text(encoding="utf-8")
text = text.replace(
    "https://api.github.com/repos/soaresfellipe/ninho/releases/latest",
    base + "/latest",
)
text = text.replace(
    "https://github.com/soaresfellipe/ninho/releases/download",
    base,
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
shutil.copyfile("target/release/ninho.exe", exe)
old_hash = hashlib.sha256(exe.read_bytes()).digest()
assert run(str(exe), "--version") == "ninho 0.1.0"
assert run(str(exe), "atualizar") == f"Ninho atualizado: v0.1.0 → {tag}."
assert run(str(exe), "--version") == f"ninho {tag[1:]}"
assert hashlib.sha256(exe.read_bytes()).digest() == new_hash
assert hashlib.sha256(exe.with_suffix(".exe.old").read_bytes()).digest() == old_hash
print("Executável novo e backup .old conferidos.")
