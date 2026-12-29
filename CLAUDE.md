# Standing rules
## Tests are never left on a side branch (Brian, 2026-12-29)
Any pre-registered or pending test gets its plan and frozen rules on main, and an entry in claude/test-plans.json, when it is designed, not later. A test that exists only on a side branch counts as not existing. Every entry stays open until it has a recorded result (written into the entry, not only a run link) or Brian explicitly decides to drop it. Nothing is silently removed.
