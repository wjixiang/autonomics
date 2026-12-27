#!/bin/bash
set -eu
curl -fLSs https://public.ukp.informatik.tu-darmstadt.de/thakur/BEIR/datasets/scifact.zip -o scifact.zip
curl -fLSs https://huggingface.co/datasets/neuclir/csl/resolve/69d5404fa1bb6baa80d59af2869748e05c60f8df/data/csl.jsonl.gz -o csl.jsonl.gz
for f in eng.tsv zho.tsv qrels.gains.txt; do
 curl -fLSs "https://huggingface.co/datasets/neuclir/tech/resolve/13ed3bb9b7b4570148026c286bed7490594d944a/data/$f" -o "$f"
done
sha256sum -c "$(dirname "$0")/data.sha256"
unzip -oq scifact.zip
