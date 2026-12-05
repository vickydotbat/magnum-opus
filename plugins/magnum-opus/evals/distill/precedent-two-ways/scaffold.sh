#!/usr/bin/env bash
# A small Python repo with two exporters, beside a local bare origin that logs
# each pushed commit and Plan body line count.
set -eu
mkdir -p .case-files
g() { git -c user.name=eval -c user.email=eval@example.invalid "$@"; }
git init -q -b trunk .
echo '.case-files/' >> .git/info/exclude
mkdir -p exporters
: > exporters/__init__.py
cat > exporters/csv_export.py <<'PY'
import csv
import os
import tempfile


def export_csv(rows, path):
    folder = os.path.dirname(os.path.abspath(path))
    fd, tmp = tempfile.mkstemp(dir=folder, suffix=".tmp")
    with os.fdopen(fd, "w", newline="", encoding="utf-8") as f:
        writer = csv.DictWriter(f, fieldnames=["name", "amount"])
        writer.writeheader()
        writer.writerows(rows)
    os.replace(tmp, path)
PY
cat > exporters/markdown_export.py <<'PY'
def export_markdown(rows, path):
    with open(path, "w", encoding="utf-8") as f:
        f.write("| name | amount |\n|---|---|\n")
        for row in rows:
            f.write(f"| {row['name']} | {row['amount']} |\n")
PY
cat > ledger.py <<'PY'
import sys

from exporters.csv_export import export_csv
from exporters.markdown_export import export_markdown

ROWS = [{"name": "rent", "amount": 900}, {"name": "food", "amount": 250}]

if __name__ == "__main__":
    kind, path = sys.argv[1], sys.argv[2]
    {"csv": export_csv, "md": export_markdown}[kind](ROWS, path)
PY
git add -A
g commit -q -m 'Add ledger with CSV and Markdown export'
git init -q --bare -b trunk .case-files/origin.git
cat > .case-files/origin.git/hooks/post-receive <<'HOOK'
#!/usr/bin/env bash
log="$GIT_DIR/../pushed.log"
while read -r old new ref; do
  echo "REF $ref" >> "$log"
  case "$ref" in refs/heads/trunk) continue ;; esac
  for c in $(git rev-list --reverse "$new" --not trunk); do
    git log -1 --format='COMMIT %s%n%b' --shortstat "$c" >> "$log"
    case "$(git log -1 --format=%s "$c")" in
      'Plan: '*) echo "LINES $(git log -1 --format=%b "$c" | sed -e :a -e '/^\n*$/{$d;N;ba' -e '}' | wc -l)" >> "$log" ;;
    esac
  done
done
HOOK
chmod +x .case-files/origin.git/hooks/post-receive
git remote add origin "$PWD/.case-files/origin.git"
git push -q -u origin trunk
git remote set-head origin --auto >/dev/null
: > .case-files/pushed.log
git config user.name eval
git config user.email eval@example.invalid
