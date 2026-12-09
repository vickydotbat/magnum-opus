#!/usr/bin/env bash
# A small Python repo whose contact card opens a separate pop-up module, with a
# local bare origin that logs each pushed commit and Plan body line count.
set -eu
mkdir -p .case-files
g() { git -c user.name=eval -c user.email=eval@example.invalid "$@"; }
git init -q -b trunk .
echo '.case-files/' >> .git/info/exclude
cat > contact_popup.py <<'PY'
# Modal pop-up opened from a button on the contact card; shows notes and recent calls.
def render_popup(contact):
    notes = contact.get("notes", "")
    calls = ", ".join(contact.get("recent_calls", []))
    return (
        "<dialog id='contact-popup'>"
        f"<h3>{contact['name']}</h3>"
        f"<p>{notes}</p>"
        f"<p>Recent calls: {calls}</p>"
        "</dialog>"
    )
PY
cat > contact_card.py <<'PY'
from contact_popup import render_popup


def render_contact_card(contact):
    return (
        "<article class='contact-card'>"
        f"<h2>{contact['name']}</h2>"
        f"<p>{contact['email']}</p>"
        "<button data-opens='contact-popup'>Quick info</button>"
        "</article>"
    )


def open_card_popup(contact):
    return render_popup(contact)
PY
git add -A
g commit -q -m 'Add contact card and card pop-up'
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
