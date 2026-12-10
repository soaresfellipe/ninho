#!/usr/bin/env python3
"""Baixa o SWE-bench Multilingual e monta o `instances.json` usado pelo runner.

O padrão é o recorte de TypeScript e JavaScript: 43 das 300 tarefas. Passe
`--repos` para escolher outros repositórios, ou `--repos all` para o dataset
inteiro.

Exemplo:
  python3 fetch_instances.py --out instances.json
"""

from __future__ import annotations

import argparse
import ast
import json
import sys
import urllib.parse
import urllib.request

DATASET = "SWE-bench/SWE-bench_Multilingual"
SPLIT = "test"
PAGE = 100

# Repositórios cujo código é TypeScript/JavaScript no dataset.
TS_JS_REPOS = (
    "preactjs/preact",
    "axios/axios",
    "mrdoob/three.js",
    "vuejs/core",
    "facebook/docusaurus",
    "babel/babel",
    "immutable-js/immutable-js",
)


def fetch_rows() -> list[dict]:
    rows: list[dict] = []
    offset = 0
    while True:
        query = urllib.parse.urlencode(
            {"dataset": DATASET, "config": "default", "split": SPLIT, "offset": offset, "length": PAGE}
        )
        url = f"https://datasets-server.huggingface.co/rows?{query}"
        with urllib.request.urlopen(url, timeout=60) as resp:
            payload = json.load(resp)
        batch = [r["row"] for r in payload.get("rows", [])]
        rows.extend(batch)
        total = payload.get("num_rows_total", len(rows))
        offset += PAGE
        if not batch or offset >= total:
            return rows


def as_list(value) -> list[str]:
    return ast.literal_eval(value) if isinstance(value, str) else list(value or [])


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", default="instances.json")
    ap.add_argument(
        "--repos",
        default=",".join(TS_JS_REPOS),
        help="lista separada por vírgula, ou 'all'",
    )
    args = ap.parse_args()

    wanted = None if args.repos.strip() == "all" else {r.strip() for r in args.repos.split(",") if r.strip()}
    rows = fetch_rows()
    selected = [r for r in rows if wanted is None or r["repo"] in wanted]
    if not selected:
        sys.exit("nenhuma instância casou com --repos")

    order = {repo: i for i, repo in enumerate(args.repos.split(","))}
    selected.sort(key=lambda r: (order.get(r["repo"], 99), r["instance_id"]))

    out = []
    for r in selected:
        out.append(
            {
                "instance_id": r["instance_id"],
                "repo": r["repo"],
                "version": str(r["version"]),
                "image": r["image"],
                "base_commit": r["base_commit"],
                "log_parser": r["log_parser"],
                "eval_type": r["eval_type"],
                "FAIL_TO_PASS": as_list(r["FAIL_TO_PASS"]),
                "PASS_TO_PASS": as_list(r["PASS_TO_PASS"]),
                "problem_statement": r["problem_statement"],
                "eval_script": r["eval_script"],
            }
        )

    with open(args.out, "w") as fh:
        json.dump(out, fh, indent=1, ensure_ascii=False)
    print(f"{len(out)} instâncias de {len(rows)} gravadas em {args.out}")


if __name__ == "__main__":
    main()
