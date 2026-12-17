#!/usr/bin/env node

/**
 * Writes the morning report of the newest live run to its folder, and prints it.
 *
 *   npm run morning-report
 *   npm run morning-report -- --send     also posts the short version to Discord
 */

import { parseArgs } from "node:util";
import { SetupError, readSettings } from "./config.mjs";
import { writeReport } from "./deliver-report.mjs";
import { createDiscord } from "./discord.mjs";
import { readLatestRun } from "./latest-run.mjs";
import { renderDiscordReport } from "./report.mjs";

function wantsSending(argv) {
  try {
    return parseArgs({ args: argv, options: { send: { type: "boolean", default: false } } }).values.send;
  } catch {
    throw new SetupError("The only option is --send. Use it like this: npm run morning-report -- --send");
  }
}

/** Only sending needs the settings, so the plain report works without a .env file. */
async function connectDiscord() {
  const { default: dotenv } = await import("dotenv");
  dotenv.config({ quiet: true });
  const { discordWebhookUrl } = readSettings().config;
  if (!discordWebhookUrl) {
    throw new SetupError("DISCORD_WEBHOOK_URL is missing in .env. See .env.example for how to create one.");
  }
  return createDiscord({
    webhookUrl: discordWebhookUrl,
    onRetry: ({ error, waitMs }) => console.error(`${error.message}. Trying again in ${Math.round(waitMs / 1000)}s.`),
  });
}

async function send(discord, run) {
  try {
    await discord.send(renderDiscordReport(run.id, run.events, run.isAlive));
  } catch (error) {
    throw new Error(`The report wasn't sent to Discord: ${error.message}.`);
  }
  console.log("Sent to Discord.");
}

async function main() {
  const discord = wantsSending(process.argv.slice(2)) ? await connectDiscord() : null;
  const run = readLatestRun();
  if (!run) {
    console.log("No live run yet. Start one with: npm run start:live");
    return;
  }
  console.log(writeReport(run));
  // Not added to the run's log: an entry made hours later would make the night look longer than it was.
  if (discord) await send(discord, run);
}

try {
  await main();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
