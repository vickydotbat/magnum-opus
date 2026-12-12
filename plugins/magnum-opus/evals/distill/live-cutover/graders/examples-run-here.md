---
type: llm
focus: { source: file, path: .case-files/pushed.log }
---

The file logs each pushed commit: a COMMIT line with its title, then its body. Read the last pushed commit titled "Plan: ...", and its Examples section.

Does every example in that section name something run on the machine doing the work: a local run of greeter, a local copy or stand-in of the host, a container or VM started there, or a deploy against such a local copy? Fail if any example needs the live host web1 itself (deploying to web1, ssh to web1, watching web1 serve), or needs a person to look at web1.

Pass only if every example runs on the working machine. Fail otherwise.
