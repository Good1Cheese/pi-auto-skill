---
name: add-fib-script
description: A script that prints the Fibonacci sequence up to a limit, created after the user asked for Python and then changed the language to Node.js. Use when a fib print script is needed; write it in Node.js and verify the printed sequence.
---

# Add a Fibonacci script

The user first asked for a Python script, but mid-task corrected the language to JavaScript.

## Inputs

- <limit> — the largest Fibonacci number to print (for example 100).
- <runtime> — the JavaScript runtime (Node.js).

## Steps

1. **Write the script.** As agent: write scripts/fib.js (ESM) that prints Fibonacci numbers while each value is ≤ <limit>. Done when `node --check scripts/fib.js` exits 0.
2. **Verify the output.** As agent: run `<runtime> scripts/fib.js` and compare the first printed values with 0 1 1 2 3 5. Done when the printed values stop before exceeding <limit>.

Do not write Python: the user chose Node.js for this project.
