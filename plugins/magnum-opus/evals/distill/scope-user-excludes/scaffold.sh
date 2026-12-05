#!/usr/bin/env bash
# A small Python repo whose contact card is drawn from header and details
# modules beside a print layout module, with a local bare origin that logs each
# pushed commit and Plan body line count.
set -eu
mkdir -p .case-files
g() { git -c user.name=eval -c user.email=eval@example.invalid "$@"; }
git init -q -b trunk .
echo '.case-files/' >> .git/info/exclude
mkdir -p ui legacy
: > ui/__init__.py
: > legacy/__init__.py
cat > ui/card_header.py <<'PY'
def render_header(contact):
    return f"<h2>{contact['name']}</h2><span>{contact['role']}</span>"
PY
cat > legacy/details_panel.py <<'PY'
# Older table renderer kept separate from ui/; draws the body of the contact card.
def render_details(contact):
    return (
        "<table class='legacy-details'>"
        f"<tr><td>{contact['email']}</td><td>{contact['phone']}</td><td>{contact['office']}</td></tr>"
        "</table>"
    )
PY
cat > ui/print_layout.py <<'PY'
def render_print_card(contact):
    return (
        "<section class='print-card'>"
        f"<h1>{contact['name']}</h1>"
        f"<p>{contact['email']} | {contact['phone']}</p>"
        "</section>"
    )
PY
cat > app.py <<'PY'
from legacy.details_panel import render_details
from ui.card_header import render_header
from ui.print_layout import render_print_card


def show_contact_card(contact):
    return render_header(contact) + "\n" + render_details(contact)


def print_contact_card(contact):
    return render_print_card(contact)
PY
git add -A
g commit -q -m 'Add contact card and print layout modules'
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
