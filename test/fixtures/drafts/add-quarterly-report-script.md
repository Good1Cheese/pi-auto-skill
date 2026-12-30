---
name: add-quarterly-report-script
description: Add a quarterly report script: a new sibling `scripts/report-q<n>.js` that prints a title line plus three placeholder metric lines (four lines). Use when the user asks for a Q<N> report script — "add scripts/report-q3.js", "same for Q3", "Q4 report", "quarterly report" — or wants a Node script printing a quarterly report with placeholder metrics.
---

# Add a quarterly report script

Each quarter gets a self-contained **sibling** script, `scripts/report-q<n>.js`, printing a **title line plus three placeholder metric lines** — **four lines** total. A new quarter is a **mirror** of the latest sibling with the quarter swapped.

## Inputs

- **Quarter** — the label the user gives, `Q<N>`: upper-case in the title (`Q3 Report`), lower-case in the file name (`report-q3.js`).
- **Metrics** — three `[name, value]` pairs. Names carry over from the latest sibling unless the user names others; every value is the placeholder `TBD` until the user supplies figures.

## Steps

1. **Read the conventions.** The repo is ESM (`"type": "module"` in `package.json`). Open the latest `scripts/report-q*.js` to mirror. Done when you hold the latest sibling's content, or know none exists.
2. **Write the sibling.** Create `scripts/report-q<n>.js` as a mirror of that sibling (shape below only when none exists), swapping the quarter everywhere it appears: the file name, both header-comment lines, and `TITLE`. Done when `grep -ni 'q[0-9]' scripts/report-q<n>.js` lists only the new quarter and `git status --short scripts/` shows that file as the only change.
3. **Verify the four lines.** Run `node --check scripts/report-q<n>.js && node scripts/report-q<n>.js | wc -l`. Done when syntax passes and the count is exactly 4: the first line is `Q<N> Report`, the other three match `Name: TBD`.
4. **Report.** Reply with the script path, the four-line output, the run command `node scripts/report-q<n>.js`, and the check result. Done when all four are in the reply.

## Shape (only when no sibling exists)

```js
#!/usr/bin/env node
// Prints a Q<N> report: a title line followed by placeholder metrics.
// Usage: node scripts/report-q<n>.js

const TITLE = 'Q<N> Report';

// Placeholder metrics — replace values with real figures once available.
const metrics = [
  ['Revenue', 'TBD'],
  ['Active users', 'TBD'],
  ['Churn rate', 'TBD'],
];

console.log(TITLE);
for (const [name, value] of metrics) {
  console.log(`${name}: ${value}`);
}
```
