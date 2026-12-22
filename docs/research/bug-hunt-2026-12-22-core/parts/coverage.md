## Coverage

Every area below was started and none was finished: the lists are the reviewers' own, from reading only unless they name a
test. The second and third run went to what the runs before had not reached. The account's usage limit stopped the six
hunters of the third run after 10 to 31 minutes; four of them had not written their notes, so their lists come from the
commands they ran. Five of the six hunters of the fifth run were stopped after 4 to 12 minutes, when the
platform asked the run to end; their notes say what they read. All suspicions of VM-1993 have a verdict (table above).

**The probes of VM-1958** (`docs/research/bug-hunt-2026-12-14-core/repro.patch`, a passing probe reproduces the defect)
ran on this tree in the second run: 14 of 16 no longer reproduce. The other two pass by design: `L1` tests the pure tag
calculation while VM-1964 fixed the race in the claim step, and `N1` expects the command to end behind a stalled reader,
which is right since VM-1673 keeps the output of host runs in files instead of memory.
