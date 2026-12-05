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
