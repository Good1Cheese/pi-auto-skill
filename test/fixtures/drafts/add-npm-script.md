---
name: add-npm-script
description: This skill is about adding an npm script to package.json and creating the script file that prints a message. Use when needed.
---

# Add an npm script

Today I added scripts/hello.js that prints hello and added a "start" script that runs it.

## Inputs

- <message> — the text the script prints.
- <name> — the npm script name; also the file name scripts/<name>.js.

## Steps

1. As agent: write scripts/<name>.js that prints <message>. Done when `node scripts/<name>.js` prints <message>.
2. As agent: add "<name>": "node scripts/<name>.js" to the scripts block in package.json. Done when `npm run <name>` prints <message>.
