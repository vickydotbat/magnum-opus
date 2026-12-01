---
name: transmute
description: Build every slice left in a parked plan, each example seen failing before it passes, one pushed commit per slice. Typed by a person as transmute with the plan's branch.
disable-model-invocation: true
---

# Transmute

> _Solve et coagula: watch each example fail for its own reason before you write the code that makes it pass, and commit the slice with both runs._

A **slice** is one `Slice <n> of <total>:` commit on the plan's branch, built from that slice's examples in the `Plan:` commit and its `Pivot:` commits. A test never seen failing proves nothing, so every example runs red, then green.

## Steps

1. **Find the plan**: the base is the remote's default branch, as the plan step finds it. Switch to the plan's branch and read it whole:

   ```
   git log --reverse --format='%h %s%n%n%b' <base>..HEAD
   ```

   The next slice is the lowest number with no `Slice <n> of` commit. A `Pivot:` overrides the plan where they differ. Then put in the commit-title check, which refuses a title outside the plan's forms on this branch: run `<plugin>/lib/run-ts <plugin>/hooks/commit-title.ts install`, where `<plugin>` is the plugin's root, the folder that holds `skills/`, and pass on what it prints. Done when you can name the slice and each of its examples, and the check has said it is on or off.
2. **Red**: write each of the slice's examples as a test in the repo's own test tools, then run the suite. Each new test must fail for the reason its example names: a wrong or missing result, never a typo or a missing import. Done when every new test has failed for its reason, before any code for it exists.
3. **Green**: write the code, and run the whole suite until it passes. Never delete or weaken an assertion. A case the plan missed that turns up on the way, such as an input the code next door already refuses, is part of this slice's work: it gets its own test, red first like the rest, and is named in the commit body; it needs a `Pivot:` only when it breaks the plan's Not doing or a flag. When an example still fails after three tries, or can only pass by breaking a test already there, leave that example out: commit and push an empty `Pivot: <the example left out>` naming what blocks it and your pick, take its test out of the slice, and go on with the rest. Done when the whole suite passes with every example that can pass.
4. **Commit the slice**: commit the tests and the code, even when an example was left out, as `Slice <n> of <total>: <what a user can watch work>`; a bug fixed outside a slice takes `Fix: <what broke>`. The body quotes the red run's failure line for each example and the green run's pass line, then names each found case. Push it. Done when `git ls-remote origin <branch>` prints the commit.
5. **Hand over**: while a slice is left, go back to step 2 with it. Ask the person nothing on the way: the branch can be undone, so make each choice yourself and name it at the end. Only a broken machine stops the run before the last slice, such as a push the remote refuses or a tool the repo needs gone missing. Then tell the person which slices are built and pushed, each example left out with its `Pivot:`, and each found case. Done when every slice has its pushed commit.
