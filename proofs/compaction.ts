// A compaction cut is checked as a fold: one header step, then one step per
// call/result span. The production check feeds every span to this machine.
import { all, bool, nat, oneOf, rule, when } from "gdp-wired";
import type { Kernel } from "./kernel.js";

export type CutBug = "a span may straddle the boundary" | "spans may precede the header" | "refusal can recover" | "budget is not checked";

export type FoldRangeBug =
  | "fold range may exceed messages"
  | "fold range may invert"
  | "fold id may repeat"
  | "fold may ignore owner"
  | "fold may break tool pairing"
  | "fold may overlap active range"
  | "fold refusal can recover"
  | "existing check before fold header";

/** Phases: 0 unstarted, 1 open, 2 refused. */
export const START = 0, OPEN = 1, REFUSED = 2;
export const cut = (bug?: CutBug) => rule("compaction cut")
  .params({ eligible: bool, afterPrevious: bool, retained: nat, budget: nat, boundary: nat })
  .inputs({ op: oneOf("header", "span"), first: nat, last: nat, paired: bool })
  .state({ phase: START })
  .flags(({ eligible, afterPrevious, retained, budget, boundary, first, last, paired }) => ({
    header: all(eligible, afterPrevious, bug === "budget is not checked" ? eligible : retained.atMost(budget)),
    safe: bug === "a span may straddle the boundary" ? paired.or(paired.not()) : paired.not().or(boundary.atMost(first), last.lt(boundary)),
  }))
  .step(({ op, phase, header, safe }) => ({
    phase: op.match({
      header: () => when(phase.eq(START).and(header), OPEN, bug === "refusal can recover" ? OPEN : REFUSED),
      span: () => when((bug === "spans may precede the header" ? phase.ne(REFUSED) : phase.eq(OPEN)).and(safe), OPEN, REFUSED),
    }),
  }));

export const foldRange = (bug?: FoldRangeBug) => rule("compaction fold range")
  .params({
    start: nat,
    end: nat,
    messageCount: nat,
    prevMaxId: nat,
    nextId: nat,
    ownerOk: bool,
    pairingSafe: bool,
  })
  .inputs({
    op: oneOf("header", "existing"),
    existingStart: nat,
    existingEnd: nat,
    existingActive: bool,
  })
  .state({ phase: START })
  .flags(({ start, end, messageCount, prevMaxId, nextId, ownerOk, pairingSafe, existingStart, existingEnd, existingActive }) => ({
    header: all(
      bug === "fold range may invert" ? end.atMost(end) : start.atMost(end),
      bug === "fold range may exceed messages" ? end.atMost(end) : end.lt(messageCount),
      bug === "fold id may repeat" ? prevMaxId.atMost(nextId) : prevMaxId.lt(nextId),
      bug === "fold may ignore owner" ? ownerOk.or(ownerOk.not()) : ownerOk,
      bug === "fold may break tool pairing" ? pairingSafe.or(pairingSafe.not()) : pairingSafe,
    ),
    disjoint: bug === "fold may overlap active range"
      ? existingActive.or(existingActive.not())
      : existingActive.not().or(end.lt(existingStart), existingEnd.lt(start)),
  }))
  .step(({ op, phase, header, disjoint }) => ({
    phase: op.match({
      header: () => when(phase.eq(START).and(header), OPEN, bug === "fold refusal can recover" ? OPEN : REFUSED),
      existing: () => when(
        (bug === "existing check before fold header" ? phase.ne(REFUSED) : phase.eq(OPEN)).and(disjoint),
        OPEN,
        REFUSED,
      ),
    }),
  }));

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const spanAllowed = (e: any) =>
  e.paired.not().or(e.boundary.atMost(e.first), e.last.lt(e.boundary));

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const rangeDisjoint = (e: any) =>
  e.existingActive.not().or(e.end.lt(e.existingStart), e.existingEnd.lt(e.start));

export const compactionKernels = (bug?: CutBug | FoldRangeBug): Kernel[] => {
  const cutBug = CUT_BUGS.includes(bug as CutBug) ? (bug as CutBug) : undefined;
  const foldBug = FOLD_RANGE_BUGS.includes(bug as FoldRangeBug) ? (bug as FoldRangeBug) : undefined;
  const r = cut(cutBug);
  const f = foldRange(foldBug);
  return [
    {
      id: "compactionCut",
      rule: r,
      laws: [
        r.law("cut_sound: an open cut is eligible, after the previous marker, and within its tail budget",
          ({ phase, eligible, afterPrevious, retained, budget }) => phase.eq(OPEN).implies(all(eligible, afterPrevious, retained.atMost(budget)))),
      ],
      stepLaws: [
        r.stepLaw("span_sound: a span keeps the cut open only if it was open and the span does not straddle the boundary",
          (e, after) => after.phase.eq(OPEN).implies(e.phase.eq(OPEN).and(spanAllowed(e))), ({ op }) => op.is("span")),
        r.stepLaw("refusal_final: a refused cut stays refused", ({ phase }, after) => phase.eq(REFUSED).implies(after.phase.eq(REFUSED))),
        r.stepLaw("header_once: a header opens only an unstarted cut", ({ phase }, after) => after.phase.eq(OPEN).implies(phase.eq(START)), ({ op }) => op.is("header")),
        r.stepLaw("cut_complete: a valid header opens a fresh cut, and an allowed span keeps it open",
          (e, after) => e.op.match({
            header: () => e.phase.eq(START).and(e.eligible, e.afterPrevious, e.retained.atMost(e.budget)).implies(after.phase.eq(OPEN)),
            span: () => e.phase.eq(OPEN).and(spanAllowed(e)).implies(after.phase.eq(OPEN)),
          })),
      ],
    },
    {
      id: "foldRange",
      rule: f,
      laws: [
        f.law("fold_header_sound: an open fold range is ordered, within message bounds, strictly monotonic in id, owner-valid, and tool-pairing safe",
          ({ phase, start, end, messageCount, prevMaxId, nextId, ownerOk, pairingSafe }) =>
            phase.eq(OPEN).implies(all(start.atMost(end), end.lt(messageCount), prevMaxId.lt(nextId), ownerOk, pairingSafe))),
      ],
      stepLaws: [
        f.stepLaw("fold_existing_disjoint: an existing fold check keeps the fold open only if it was open and disjoint from active folds",
          (e, after) => after.phase.eq(OPEN).implies(e.phase.eq(OPEN).and(rangeDisjoint(e))), ({ op }) => op.is("existing")),
        f.stepLaw("fold_refusal_final: a refused fold stays refused", ({ phase }, after) => phase.eq(REFUSED).implies(after.phase.eq(REFUSED))),
        f.stepLaw("fold_header_once: a header opens only an unstarted fold check", ({ phase }, after) => after.phase.eq(OPEN).implies(phase.eq(START)), ({ op }) => op.is("header")),
        f.stepLaw("fold_complete: a valid header opens a fold check, and any disjoint existing fold keeps it open",
          (e, after) => e.op.match({
            header: () => e.phase.eq(START).and(e.start.atMost(e.end), e.end.lt(e.messageCount), e.prevMaxId.lt(e.nextId), e.ownerOk, e.pairingSafe).implies(after.phase.eq(OPEN)),
            existing: () => e.phase.eq(OPEN).and(rangeDisjoint(e)).implies(after.phase.eq(OPEN)),
          })),
      ],
    },
  ];
};
export const CUT_BUGS: CutBug[] = ["a span may straddle the boundary", "spans may precede the header", "refusal can recover", "budget is not checked"];
export const FOLD_RANGE_BUGS: FoldRangeBug[] = [
  "fold range may exceed messages",
  "fold range may invert",
  "fold id may repeat",
  "fold may ignore owner",
  "fold may break tool pairing",
  "fold may overlap active range",
  "fold refusal can recover",
  "existing check before fold header",
];
export const COMPACTION_BUGS: Array<CutBug | FoldRangeBug> = [...CUT_BUGS, ...FOLD_RANGE_BUGS];
