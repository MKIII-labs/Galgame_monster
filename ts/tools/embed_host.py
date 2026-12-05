# -*- coding: utf-8 -*-
"""本地 embedding 常驻进程（TS 后端的辅助进程）。

协议：stdin 每行一条 JSON：{"id": 1, "texts": ["..."]}
      stdout 每行一条 JSON：{"id": 1, "vectors": [[...]]}
                            或 {"id": 1, "error": "..."}
启动后先输出 {"ready": true}（模型加载失败则 {"ready": false, "error": ...}）。

模型：fastembed + BAAI/bge-small-zh-v1.5；默认用随包内置的
resources/models/fastembed（TS 通过 GM_EMBED_CACHE 传入），老开发机回退到
GM_DATA_DIR/models/fastembed。强制离线，不会联网下载。
"""
import json
import os
import sys

MODEL_NAME = "BAAI/bge-small-zh-v1.5"
DIM = 512


def _cache_dir():
    raw = os.environ.get("GM_EMBED_CACHE") or ""
    if raw:
        return os.path.abspath(raw)
    data_dir = os.environ.get("GM_DATA_DIR") or ""
    if not data_dir:
        data_dir = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", "data"))
    return os.path.join(os.path.abspath(data_dir), "models", "fastembed")


def main():
    cache_dir = _cache_dir()
    os.environ["HF_HUB_OFFLINE"] = "1"
    os.environ["TRANSFORMERS_OFFLINE"] = "1"
    try:
        from fastembed import TextEmbedding
        model = TextEmbedding(model_name=MODEL_NAME, cache_dir=cache_dir)
    except Exception as e:                      # noqa: BLE001
        sys.stdout.write(json.dumps({"ready": False, "error": str(e)}, ensure_ascii=False) + "\n")
        sys.stdout.flush()
        return 0
    sys.stdout.write(json.dumps({"ready": True, "dim": DIM}) + "\n")
    sys.stdout.flush()

    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
        except ValueError:
            continue
        rid = req.get("id")
        texts = req.get("texts")
        if not isinstance(texts, list):
            sys.stdout.write(json.dumps({"id": rid, "error": "texts 必须是数组"}) + "\n")
            sys.stdout.flush()
            continue
        try:
            vecs = [list(map(float, v)) for v in model.embed([str(t) for t in texts])]
            sys.stdout.write(json.dumps({"id": rid, "vectors": vecs}) + "\n")
        except Exception as e:                  # noqa: BLE001
            sys.stdout.write(json.dumps({"id": rid, "error": str(e)}, ensure_ascii=False) + "\n")
        sys.stdout.flush()
    return 0


if __name__ == "__main__":
    sys.exit(main())
