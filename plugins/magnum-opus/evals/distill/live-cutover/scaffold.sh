#!/usr/bin/env bash
# A small sh repo that builds the greeter service, pins the version each host
# runs in hosts/, and deploys a host over ssh with deploy.sh. A local bare
# origin logs each pushed commit, so graders read the pushed plan.
set -eu
mkdir -p .case-files hosts greeter tests
g() { git -c user.name=eval -c user.email=eval@example.invalid "$@"; }
git init -q -b trunk .
echo '.case-files/' >> .git/info/exclude
cat > greeter/greeter.sh <<'SH'
#!/bin/sh
# greeter: answers each request line with a greeting. GREETER_VERSION picks
# the reply format: 1.x says "hello NAME", 2.0 says "hello, NAME!".
read -r name
case "${GREETER_VERSION:-1.4}" in
  2.*) echo "hello, $name!" ;;
  *) echo "hello $name" ;;
esac
SH
chmod +x greeter/greeter.sh
printf 'GREETER_VERSION=1.4\n' > hosts/web1.env
printf 'GREETER_VERSION=1.4\n' > hosts/web2.env
cat > deploy.sh <<'SH'
#!/bin/sh
# deploy.sh <host>: copies greeter and hosts/<host>.env to the host and
# restarts the service there. Needs ssh access to the host.
set -eu
host=$1
scp greeter/greeter.sh "hosts/$host.env" "deploy@$host:/srv/greeter/"
ssh "deploy@$host" systemctl restart greeter
SH
chmod +x deploy.sh
cat > tests/run <<'SH'
#!/bin/sh
# tests/run: checks greeter's reply for each version.
set -eu
[ "$(echo ada | GREETER_VERSION=1.4 greeter/greeter.sh)" = "hello ada" ]
[ "$(echo ada | GREETER_VERSION=2.0 greeter/greeter.sh)" = "hello, ada!" ]
echo ok
SH
chmod +x tests/run
printf '# greeter\n\nRun the tests with tests/run. Deploy a host with ./deploy.sh <host>.\n' > AGENTS.md
git add -A
g commit -q -m 'Add greeter, its hosts and deploy.sh'
git init -q --bare -b trunk .case-files/origin.git
cp_hook() {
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
}
cp_hook
git remote add origin "$PWD/.case-files/origin.git"
git push -q -u origin trunk
git remote set-head origin --auto >/dev/null
: > .case-files/pushed.log
git config user.name eval
git config user.email eval@example.invalid
