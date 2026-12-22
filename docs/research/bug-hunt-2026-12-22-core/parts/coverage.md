## Coverage

Every area below was started and none was finished: the lists are the reviewers' own, from reading only unless they name a
test. The second run went to what the first had not reached. All suspicions of VM-1993 have a verdict (table above).

**The probes of VM-1958** (`docs/research/bug-hunt-2026-12-14-core/repro.patch`, a passing probe reproduces the defect)
ran on this tree in the second run: 14 of 16 no longer reproduce. The other two pass by design: `L1` tests the pure tag
calculation while VM-1964 fixed the race in the claim step, and `N1` expects the command to end behind a stalled reader,
which is right since VM-1673 keeps the output of host runs in files instead of memory.
