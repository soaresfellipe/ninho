#!/usr/bin/env python3
"""Runner em lote do Ninho no SWE-bench Multilingual, dentro de um box InstaBox.

Cada instância roda em um container da própria tarefa, com o binário do Ninho
montado read-only. O patch é extraído do `/testbed` e corrigido com o
`eval_script` oficial do dataset e os parsers oficiais do pacote `swebench`.

Comandos:
  upload  [--all | ID...]     envia prompt/eval/meta de cada instância para o box
  batch   [--all | ID...]     roda as pendentes, corrige e guarda os artefatos
  run     ID...               roda sem corrigir
  parse   [--all | ID...]     correção oficial sobre os artefatos já baixados
  report                      gera report.json, preds.json e preds.jsonl
  control ID...               roda o eval SEM o patch, para provar que o alvo falha
  status                      quantas rodaram e quantas foram corrigidas

Exemplo:
  python3 runner.py --root . --box ninho-eval batch --all --workers 2
"""

from __future__ import annotations

import argparse
import base64
import io
import json
import os
import re
import subprocess
import sys
import tarfile
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

MODEL_NAME = "ninho-s5"
PROMPT_SUFFIX = (
    "\n\nFix the issue in the repository at /testbed. "
    "Do not modify existing tests. When you are done, stop.\n"
)
ARTIFACTS = (
    "prompt.txt eval.sh meta.json out.json err.log agent_exit head.txt patch.diff "
    "patch_apply.txt patch_apply.log status.txt grade.log grade_exit"
)
# o exec corta stdout perto de 1 MiB, então os artefatos descem em partes
CHUNK = 640_000
GZIP_MAGIC = b"\x1f\x8b"

_lock = threading.Lock()


class Runner:
    def __init__(self, args: argparse.Namespace) -> None:
        self.root = Path(args.root).resolve()
        self.box = args.box
        self.binary = args.binary
        self.max_steps = args.max_steps
        self.agent_timeout = args.agent_timeout
        self.tasks_dir = args.tasks_dir
        self.key_file = Path(args.key_file) if args.key_file else None
        self.key_env = args.key_env
        self.results = self.root / "results"

    # MARK: infraestrutura do box
    def ib(self, script: str, stdin: bytes | None = None, timeout: int = 600):
        cmd = ["instabox", "exec", self.box, "--timeout", str(min(timeout, 600))]
        if stdin is not None:
            cmd.append("--stdin")
        cmd += ["--", "bash", "-c", script]
        return subprocess.run(cmd, input=stdin, capture_output=True, timeout=min(timeout, 600) + 60)

    def ib_bg(self, script: str) -> str:
        res = subprocess.run(
            ["instabox", "exec", "--background", self.box, "--", "bash", "-c", script],
            capture_output=True,
            timeout=180,
        )
        out = res.stdout.decode(errors="replace").strip().splitlines()
        if res.returncode != 0 or not out:
            raise RuntimeError(f"background falhou: {res.stderr.decode(errors='replace')[-500:]}")
        return out[-1].strip()

    def ib_wait(self, job: str, limit: int = 2700) -> int:
        try:
            res = subprocess.run(
                ["instabox", "jobs", "wait", self.box, job], capture_output=True, timeout=limit
            )
            return res.returncode
        except subprocess.TimeoutExpired:
            return 124

    def read_key(self) -> bytes:
        if self.key_file:
            value = self.key_file.read_text().strip()
        else:
            value = os.environ.get(self.key_env, "").strip()
        if not value:
            raise SystemExit(f"chave ausente: passe --key-file ou defina {self.key_env}")
        return f"{self.key_env}={value}\n".encode()

    # MARK: estado
    def instances(self) -> dict[str, dict]:
        path = self.root / "instances.json"
        if not path.exists():
            raise SystemExit(f"{path} não existe; rode fetch_instances.py antes")
        return {r["instance_id"]: r for r in json.loads(path.read_text())}

    def load_state(self) -> dict:
        path = self.root / "state.json"
        return json.loads(path.read_text()) if path.exists() else {}

    def save_state(self, state: dict) -> None:
        tmp = self.root / "state.json.tmp"
        tmp.write_text(json.dumps(state, indent=1, ensure_ascii=False))
        tmp.replace(self.root / "state.json")

    def update(self, iid: str, entry: dict) -> None:
        with _lock:
            state = self.load_state()
            state[iid] = {**state.get(iid, {}), **entry}
            self.save_state(state)

    # MARK: envio dos arquivos da instância
    def upload(self, ids: list[str], inst: dict[str, dict]) -> None:
        for iid in ids:
            row = inst[iid]
            files = {
                "prompt.txt": row["problem_statement"].rstrip() + PROMPT_SUFFIX,
                "eval.sh": row["eval_script"],
                "meta.json": json.dumps(
                    {
                        "instance_id": iid,
                        "repo": row["repo"],
                        "version": row["version"],
                        "image": row["image"],
                        "base_commit": row["base_commit"],
                        "log_parser": row["log_parser"],
                        "eval_type": row["eval_type"],
                        "FAIL_TO_PASS": row["FAIL_TO_PASS"],
                        "PASS_TO_PASS": row["PASS_TO_PASS"],
                        "max_steps": self.max_steps,
                        "agent_timeout_s": self.agent_timeout,
                    },
                    indent=1,
                ),
            }
            buf = io.BytesIO()
            with tarfile.open(fileobj=buf, mode="w:gz") as tar:
                for name, content in files.items():
                    data = content.encode()
                    info = tarfile.TarInfo(name)
                    info.size = len(data)
                    info.mode = 0o644
                    tar.addfile(info, io.BytesIO(data))
            script = (
                f"set -e; D={self.tasks_dir}/{iid}; mkdir -p \"$D\"; "
                "base64 -d | tar -xzf - -C \"$D\"; ls \"$D\" | tr '\\n' ' '"
            )
            res = self.ib(script, stdin=base64.b64encode(buf.getvalue()), timeout=120)
            if res.returncode != 0:
                raise SystemExit(f"upload {iid} falhou: {res.stderr.decode()[-800:]}")
            print(f"upload ok {iid}", flush=True)

    # MARK: execução
    def prepare_script(self, iid: str, image: str) -> str:
        return f"""
set -o pipefail
IFS= read -r K || true
export {self.key_env}="${{K#{self.key_env}=}}"
ID='{iid}'
IMG='{image}'
D={self.tasks_dir}/$ID
docker rm -f "n-$ID" >/dev/null 2>&1
free_gb=$(df --output=avail -BG / | tail -1 | tr -dc '0-9')
if [ "${{free_gb:-0}}" -lt 9 ]; then docker image prune -af >/dev/null 2>&1; fi
docker pull -q "$IMG" >/dev/null 2>&1 || {{ echo pull_fail; exit 91; }}
docker run -d --name "n-$ID" \\
  -v {self.binary}:/opt/ninho:ro \\
  -v "$D:/tasks" \\
  -e {self.key_env} \\
  -w /testbed "$IMG" sleep infinity >/dev/null || {{ echo run_fail; exit 92; }}
docker exec "n-$ID" bash -lc 'cd /testbed && git rev-parse HEAD > /tasks/head.txt 2>&1; git status --porcelain | head -5 >> /tasks/head.txt; for x in .ninho/ core core.*; do grep -qxF "$x" .git/info/exclude 2>/dev/null || echo "$x" >> .git/info/exclude; done; true'
echo prepared
"""

    def agent_script(self, iid: str) -> str:
        return f"""ID='{iid}'
D={self.tasks_dir}/$ID
docker exec "n-$ID" bash -lc 'cd /testbed && timeout {self.agent_timeout} /opt/ninho run "$(cat /tasks/prompt.txt)" --cwd /testbed --max-steps {self.max_steps} --trust full --no-verify --json > /tasks/out.json 2> /tasks/err.log; echo $? > /tasks/agent_exit'
docker exec "n-$ID" bash -lc 'cd /testbed && git add -A >/dev/null 2>&1; git -c core.fileMode=false diff --binary HEAD > /tasks/patch.diff 2>/dev/null; git reset -q; git status --porcelain | head -40 > /tasks/status.txt; true'
docker exec "n-$ID" bash -lc 'cd /testbed && (git apply --whitespace=nowarn /tasks/patch.diff > /tasks/patch_apply.log 2>&1 && echo ok || echo FAIL) > /tasks/patch_apply.txt; bash /tasks/eval.sh > /tasks/grade.log 2>&1; echo $? > /tasks/grade_exit'
cd "$D" || exit 1
rm -f art.* artifacts.tgz
tar -czf artifacts.tgz {ARTIFACTS} 2>/dev/null
gzip -t artifacts.tgz && base64 -w0 artifacts.tgz | split -b {CHUNK} - art. && echo parts=$(ls art.* | wc -l)
echo job_done
"""

    def fetch_artifacts(self, iid: str, image: str) -> None:
        last_error = "sem tentativa"
        for _ in range(3):
            resplit = self.ib(
                f"cd {self.tasks_dir}/{iid} && gzip -t artifacts.tgz"
                f" && rm -f art.* && base64 -w0 artifacts.tgz | split -b {CHUNK} - art."
                " && ls art.* && du -cb art.* | tail -1 | cut -f1"
            )
            lines = resplit.stdout.decode().split()
            parts = sorted(x for x in lines if x.startswith("art."))
            expected = int(lines[-1]) if lines and lines[-1].isdigit() else 0
            if not parts:
                last_error = f"sem partes de artefato: {resplit.stdout[-200:]!r} {resplit.stderr[-200:]!r}"
                time.sleep(5)
                continue
            raw = bytearray()
            for part in parts:
                res = self.ib(f"cat {self.tasks_dir}/{iid}/{part}", timeout=120)
                if res.returncode != 0:
                    raise RuntimeError(f"cat {part} rc={res.returncode}")
                raw += res.stdout.strip()
            # o exec pode grudar avisos de versão na saída; base64 ignora o resto
            clean = re.sub(rb"[^A-Za-z0-9+/=]", b"", bytes(raw))
            try:
                payload = base64.b64decode(clean)
            except Exception as exc:  # noqa: BLE001
                last_error = f"base64 inválido: {exc}"
                continue
            if expected and len(clean) != expected:
                last_error = f"download truncado: {len(clean)} de {expected} bytes"
                time.sleep(5)
                continue
            if not payload.startswith(GZIP_MAGIC):
                last_error = f"artefato não é gzip (começa com {payload[:8]!r})"
                time.sleep(10)
                continue
            dest = self.results / iid
            dest.mkdir(parents=True, exist_ok=True)
            with tarfile.open(fileobj=io.BytesIO(payload), mode="r:gz") as tar:
                tar.extractall(dest)
            break
        else:
            raise RuntimeError(last_error)
        cid = f"n-{iid}"
        self.ib(
            f"docker rm -f {cid} >/dev/null 2>&1; "
            "free=$(df --output=avail -BG / | tail -1 | tr -dc '0-9'); "
            f"if [ \"${{free:-0}}\" -lt 9 ]; then docker rmi -f {image} >/dev/null 2>&1; fi; "
            f"rm -f {self.tasks_dir}/{iid}/art.* {self.tasks_dir}/{iid}/artifacts.tgz",
            timeout=300,
        )

    def run_one(self, iid: str, inst: dict[str, dict]) -> dict:
        row = inst[iid]
        image = row["image"]
        started = time.time()
        entry: dict = {"instance_id": iid, "repo": row["repo"], "image": image}
        try:
            res = self.ib(self.prepare_script(iid, image), stdin=self.read_key(), timeout=600)
            if res.returncode != 0:
                raise RuntimeError(
                    f"prepare rc={res.returncode}: {res.stdout.decode()[-300:]} {res.stderr.decode()[-300:]}"
                )
            job = self.ib_bg(self.agent_script(iid))
            rc = self.ib_wait(job)
            self.fetch_artifacts(iid, image)
            entry.update({"fetched": True, "job_rc": rc, "elapsed_s": round(time.time() - started, 1)})
        except Exception as exc:  # noqa: BLE001
            entry.update(
                {"fetched": False, "error": str(exc)[-800:], "elapsed_s": round(time.time() - started, 1)}
            )
        self.update(iid, entry)
        print(f"run {'ok' if entry.get('fetched') else 'ERRO'} {iid} {entry['elapsed_s']}s", flush=True)
        return entry

    # MARK: correção oficial
    def parse_one(self, iid: str, inst: dict[str, dict]) -> dict:
        from swebench.harness.constants import EvalType
        from swebench.harness.grading import get_eval_report
        from swebench.types import TestSpec

        row = inst[iid]
        spec = TestSpec(
            instance_id=iid,
            image=row["image"],
            eval_script_list=[row["eval_script"]],
            repo=row["repo"],
            version=row["version"],
            FAIL_TO_PASS=row["FAIL_TO_PASS"],
            PASS_TO_PASS=row["PASS_TO_PASS"],
            log_parser=row["log_parser"],
            eval_type=EvalType(row["eval_type"]).value,
        )
        d = self.results / iid
        patch_file = d / "patch.diff"
        patch = patch_file.read_text(errors="replace") if patch_file.exists() else ""
        prediction = {
            "instance_id": iid,
            "model_name_or_path": MODEL_NAME,
            "model_patch": patch if patch.strip() else "",
        }
        report = get_eval_report(spec, prediction, str(d / "grade.log"), True)
        res = report.get(iid, report)
        try:
            out = json.loads((d / "out.json").read_text() or "{}")
        except json.JSONDecodeError:
            out = {}
        meter = out.get("meterLine", "") or ""
        m_brl = re.search(r"R\$\s*([\d.,]+)", meter)
        m_min = re.search(r"([\d.]+)m\s*$", meter)
        entry = {
            "resolved": bool(res.get("resolved")),
            "patch_exists": bool(res.get("patch_exists")),
            "patch_applied": bool(res.get("patch_successfully_applied")),
            "infra_failure": bool(res.get("infra_failure")),
            "steps": out.get("steps"),
            "cost_brl": float(m_brl.group(1).replace(".", "").replace(",", ".")) if m_brl else None,
            "agent_min": float(m_min.group(1)) if m_min else None,
            "usage": out.get("usage"),
            "tests": res.get("tests_status"),
            "final_text": (out.get("finalText") or "")[:400],
        }
        self.update(iid, entry)
        return entry

    # MARK: controle (sem patch)
    def control(self, iid: str, inst: dict[str, dict]) -> None:
        row = inst[iid]
        cid = f"c-{iid}"
        script = f"""
ID='{iid}'; IMG='{row["image"]}'; D={self.tasks_dir}/$ID
docker rm -f {cid} >/dev/null 2>&1
docker pull -q "$IMG" >/dev/null 2>&1 || {{ echo pull_fail; exit 91; }}
docker run -d --name {cid} -v "$D:/tasks" -w /testbed "$IMG" sleep infinity >/dev/null || exit 92
docker exec {cid} bash -lc 'cd /testbed && git checkout -- . && bash /tasks/eval.sh > /tasks/control.log 2>&1; echo $? > /tasks/control_exit'
docker rm -f {cid} >/dev/null 2>&1
cd "$D" || exit 1
rm -f ctl.*
base64 -w0 control.log | split -b {CHUNK} - ctl. && ls ctl.* | wc -l
"""
        res = self.ib(script, timeout=600)
        if res.returncode != 0:
            raise SystemExit(f"control {iid} falhou: {res.stderr.decode()[-400:]}")
        parts = sorted(x for x in self.ib(f"ls {self.tasks_dir}/{iid}/ctl.*").stdout.decode().split() if "ctl." in x)
        data = bytearray()
        for part in parts:
            data += self.ib(f"cat {self.tasks_dir}/{iid}/{part}").stdout.strip()
        dest = self.results / iid
        dest.mkdir(parents=True, exist_ok=True)
        (dest / "control.log").write_bytes(base64.b64decode(bytes(data)))
        print(f"controle gravado em {dest / 'control.log'}", flush=True)


def build_report(runner: Runner, inst: dict[str, dict]) -> dict:
    state = runner.load_state()
    rows = []
    for iid, row in inst.items():
        e = state.get(iid, {})
        if "resolved" not in e:
            continue
        rows.append(
            {
                "instance_id": iid,
                "repo": row["repo"],
                "resolved": e["resolved"],
                "steps": e.get("steps"),
                "cost_brl": e.get("cost_brl"),
                "agent_min": e.get("agent_min"),
                "wall_s": e.get("elapsed_s"),
                "patch_applied": e.get("patch_applied"),
                "infra_failure": e.get("infra_failure"),
            }
        )
    (runner.root / "report.json").write_text(json.dumps(rows, indent=1, ensure_ascii=False))
    preds = {}
    for iid in inst:
        pf = runner.results / iid / "patch.diff"
        if pf.exists():
            text = pf.read_text(errors="replace")
            if text.strip():
                preds[iid] = text
    (runner.root / "preds.json").write_text(json.dumps(preds, indent=1, ensure_ascii=False))
    with (runner.root / "preds.jsonl").open("w") as fh:
        for iid, patch in preds.items():
            fh.write(
                json.dumps(
                    {"instance_id": iid, "model_name_or_path": MODEL_NAME, "model_patch": patch}
                )
                + "\n"
            )
    total = len(rows)
    ok = sum(1 for r in rows if r["resolved"])
    cost = sum(r["cost_brl"] or 0 for r in rows)
    summary = {
        "total": total,
        "resolved": ok,
        "rate_pct": round(ok / total * 100, 1) if total else 0.0,
        "cost_brl": round(cost, 2),
        "cost_per_task_brl": round(cost / total, 3) if total else 0.0,
    }
    print(json.dumps(summary, indent=1))
    return summary


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("cmd", choices=["upload", "batch", "run", "parse", "report", "control", "status"])
    ap.add_argument("ids", nargs="*")
    ap.add_argument("--all", action="store_true")
    ap.add_argument("--root", default=".", help="diretório de trabalho (instances.json, state.json, results/)")
    ap.add_argument("--box", default="ninho-eval", help="nome do sandbox InstaBox")
    ap.add_argument("--binary", default="/data/ninho/ninho", help="caminho do binário do Ninho no box")
    ap.add_argument("--tasks-dir", default="/data/tasks", help="diretório de tarefas no box")
    ap.add_argument("--max-steps", type=int, default=200)
    ap.add_argument("--agent-timeout", type=int, default=900, help="segundos de parede por tarefa")
    ap.add_argument("--workers", type=int, default=2)
    ap.add_argument("--key-file", default="", help="arquivo com a MARITACA_API_KEY")
    ap.add_argument("--key-env", default="MARITACA_API_KEY")
    args = ap.parse_args()

    runner = Runner(args)
    runner.results.mkdir(parents=True, exist_ok=True)
    inst = runner.instances()

    if args.cmd == "status":
        state = runner.load_state()
        ran = sum(1 for i in inst if state.get(i, {}).get("fetched"))
        done = sum(1 for i in inst if "resolved" in state.get(i, {}))
        print(f"rodadas: {ran}/{len(inst)}  corrigidas: {done}/{len(inst)}")
        return

    if args.cmd == "upload":
        runner.upload(list(inst) if args.all else args.ids, inst)
        return

    if args.cmd == "run":
        with ThreadPoolExecutor(max_workers=args.workers) as pool:
            list(pool.map(lambda i: runner.run_one(i, inst), args.ids))
        return

    if args.cmd == "batch":
        ids = list(inst) if args.all else args.ids
        state = runner.load_state()
        todo = [i for i in ids if not state.get(i, {}).get("fetched")]
        print(f"lote: {len(todo)} de {len(ids)} a rodar, workers={args.workers}", flush=True)
        with ThreadPoolExecutor(max_workers=args.workers) as pool:
            list(pool.map(lambda i: runner.run_one(i, inst), todo))
        for i in todo:
            try:
                e = runner.parse_one(i, inst)
                print(f"parse {i} resolved={e['resolved']}", flush=True)
            except Exception as exc:  # noqa: BLE001
                print(f"parse falhou {i}: {exc}", flush=True)
        return

    if args.cmd == "parse":
        for i in list(inst) if args.all else args.ids:
            try:
                e = runner.parse_one(i, inst)
                print(f"parse {i} resolved={e['resolved']} steps={e['steps']}", flush=True)
            except Exception as exc:  # noqa: BLE001
                print(f"parse falhou {i}: {exc}", flush=True)
        return

    if args.cmd == "control":
        for i in args.ids:
            runner.control(i, inst)
        return

    build_report(runner, inst)


if __name__ == "__main__":
    main()
