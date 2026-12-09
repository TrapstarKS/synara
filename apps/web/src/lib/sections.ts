// FILE: sections.ts
// Purpose: Groups rows into ordered, labelled sections and sets finished rows apart.
// Layer: web UI utility (pure, no React)
// Exports: buildSections, Section, BuildSectionsInput
// Why: The Tasks view and the Bots board group rows the same way ("Needs you",
//      "Running", ...); both build on this instead of copying the grouping.

export interface Section<K, R> {
  key: K;
  label: string;
  rows: R[];
}

export interface BuildSectionsInput<K, R> {
  rows: readonly R[];
  /** Section of an open row. A key missing from `order` drops the row. */
  sectionOf: (row: R) => K;
  /** Section order; sections without rows are left out. */
  order: readonly K[];
  labelOf: (key: K) => string;
  /** Order of rows inside each section. */
  compare: (left: R, right: R) => number;
  /** Rows that go to `completed` instead of a section. */
  isCompleted?: (row: R) => boolean;
  /** Order of `completed`; input order when omitted. */
  compareCompleted?: (left: R, right: R) => number;
}

export function buildSections<K, R>(
  input: BuildSectionsInput<K, R>,
): { sections: Section<K, R>[]; completed: R[] } {
  const { rows, sectionOf, order, labelOf, compare, isCompleted, compareCompleted } = input;
  const bySection = new Map<K, R[]>();
  const completed: R[] = [];
  for (const row of rows) {
    if (isCompleted?.(row)) {
      completed.push(row);
      continue;
    }
    const key = sectionOf(row);
    const list = bySection.get(key);
    if (list) list.push(row);
    else bySection.set(key, [row]);
  }
  const sections = order.flatMap((key) => {
    const sectionRows = bySection.get(key);
    return sectionRows && sectionRows.length > 0
      ? [{ key, label: labelOf(key), rows: sectionRows.toSorted(compare) }]
      : [];
  });
  if (compareCompleted) completed.sort(compareCompleted);
  return { sections, completed };
}
