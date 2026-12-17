#!/usr/bin/env node

/** Stands in for the tirion program. Reads its prompt from stdin and prints a result-json object. */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createEffects } from "./helpers.mjs";

const folder = "..";
const effects = createEffects(folder);
const text = readFileSync(0, "utf8");
const isEdit = process.argv.includes("build");

function answer() {
  if (text.includes("You are Scout")) return '{"decision":"fix","reason":"Safe.","instructions":"Use const."}';
  return "Use const in app.js\n\nReplaces var with const.";
}

async function edit() {
  effects.add("edit", { secrets: Object.keys(process.env).filter((name) => /TOKEN/.test(name)) });
  if (existsSync(`${folder}/hang`) && readFileSync(`${folder}/hang`, "utf8") === "fix") {
    writeFileSync("app.js", "half a fi");
    writeFileSync("leftover.txt", "from the half-finished edit");
    effects.add("hanging", { pid: process.pid });
    await new Promise((resolve) => setTimeout(resolve, 120_000));
  }
  writeFileSync("app.js", "const a = 1;\n");
}

if (isEdit) await edit();
else effects.add("agent", { scout: text.includes("You are Scout") });
console.log(JSON.stringify({ schema_version: 1, outcome: { status: "completed" }, exit_code: 0, final_text: isEdit ? "Done" : answer() }));
