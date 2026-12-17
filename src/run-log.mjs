/**
 * The run log. Every entry goes to night-shift.log for people and events.jsonl for the reports.
 */

import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const EVENTS = "events.jsonl";
const TEXT = "night-shift.log";
const TOKEN_SHAPE = /\b(?:gh[a-z]_|github_pat_|sq[a-z]_|sk-)\w[\w-]{10,}/g;

export function createRedactor(secrets) {
  const known = secrets.filter(Boolean);
  return (text) =>
    known
      .reduce((result, secret) => result.replaceAll(secret, "[hidden]"), text)
      .replace(TOKEN_SHAPE, "[hidden]")
      .replaceAll(homedir(), "~");
}

const two = (number) => String(number).padStart(2, "0");

/** Local time with its offset, such as 2026-12-17 22:04:11 +05:30. */
export function localTime(date) {
  const offset = -date.getTimezoneOffset();
  const sign = offset < 0 ? "-" : "+";
  const day = [date.getFullYear(), two(date.getMonth() + 1), two(date.getDate())].join("-");
  const time = [date.getHours(), date.getMinutes(), date.getSeconds()].map(two).join(":");
  return `${day} ${time} ${sign}${two(Math.floor(Math.abs(offset) / 60))}:${two(Math.abs(offset) % 60)}`;
}

/** A kill can cut the last line short. Finishing it keeps the next entry on a line of its own. */
function endLastLine(path) {
  if (existsSync(path) && !readFileSync(path, "utf8").endsWith("\n")) appendFileSync(path, "\n");
}

export function createLog(folder, { secrets = [], echo = console.log, now = Date.now } = {}) {
  const redact = createRedactor(secrets);
  const eventsPath = join(folder, EVENTS);
  const textPath = join(folder, TEXT);
  endLastLine(eventsPath);
  endLastLine(textPath);
  return {
    event(who, event, message, data = {}) {
      const date = new Date(now());
      const entry = { time: date.toISOString(), who, event, message, ...data };
      const line = `${localTime(date)}  ${who.padEnd(9)}  ${redact(message.replaceAll(/\s+/g, " "))}`;
      appendFileSync(eventsPath, `${redact(JSON.stringify(entry))}\n`);
      appendFileSync(textPath, `${line}\n`);
      echo(line);
    },
  };
}

function parseLine(line) {
  try {
    return [JSON.parse(line)];
  } catch {
    return []; // A line cut short by a kill.
  }
}

export function readEvents(folder) {
  const path = join(folder, EVENTS);
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8").split("\n").flatMap(parseLine);
}
