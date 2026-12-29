---
name: blood
description: Write, test, build and debug Blood code in Flow. Use for .blood files, package.blood, workspace.blood, Blood compiler diagnostics, ownership, effects and runtime traps.
license: MIT
---

# Blood

Use Blood 0.0.26. Follow the [Flow setup and test commands](../../../AGENTS.md) from the repository root. In the guides below, use `.tools/blood/bin/blood` for `blood`.

## Work on a change

1. Read the affected code and tests. Run `.tools/blood/bin/blood map --outline main.blood` to see the entry file. Use `show --callers` with a symbol to find its callers.
2. Edit the source files, not the Blood store. On the default store branch, Blood reads disk changes automatically unless you use `--frozen`.
3. Run the relevant Blood tests during edits. Exit code 2 can mean that no test matched. A selected test checks only the code it reaches and can miss `main()`.
4. Run the full checks and build in [AGENTS.md](../../../AGENTS.md). For a compiler error, fix the first cause before you act on later `callee_facts` messages.

## Write Blood

- Use `pub` for exports and `priv` for internal definitions. Use `@derive(Copy)` for types that can be copied. Use `linear struct` for resources that must be consumed.
- Write `let i: u64 = 0` and `i += 1`, not `let mut`. Put one statement on each line. Do not add trailing semicolons.
- Parameters borrow by default. Use `f(mut x)` for exclusive access and `f(move x)` to transfer ownership. A view does not keep its buffer alive.
- Put effects after the return type: `fn f(x: T) -> U needs { S } fails { E }`. Supply services with `provide`. Use `?` to propagate a failure or `catch` to handle it. `defer` does not run after a trap.
- Use `if x is .Some(v)` or `let .Some(v) = x else { return }`. Use `get_view` or `get_cloned` for optional access. `get` can fail. An invalid index traps.
- String offsets are byte offsets. Check UTF-8 boundaries before slicing. Use `s.push(t)` to append text and `s.len()` for the byte count.

## Look up details

| Need | Source |
| --- | --- |
| Syntax, ownership, services and closures | [Language guide](references/language.md) |
| Checker codes and diagnostic formats | [Checker diagnostics](references/errors.md) |
| Runtime errors and rejected commands | [Traps and examples](references/traps.md) |
| Standard library signatures | `.tools/blood/bin/blood guide std` or `.tools/blood/bin/blood map --sig 'std.text.*'` |
| Other offline topics | `.tools/blood/bin/blood guide list`, then `guide effects`, `guide concurrency` or `guide testing` |

Adapted from the [Blood v0.0.23 skill](https://github.com/anomalyco/blood/tree/v0.0.23/skills/blood) bundled with the compiler. The three reference guides are unchanged. Paths in those guides for compiler sources, packages and examples refer to the upstream Blood repository. See the [MIT license](LICENSE).
