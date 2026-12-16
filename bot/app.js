"use strict";

const { App, LogLevel } = require("@slack/bolt");
const { loadConfig } = require("./config");
const { createGithubClient } = require("./github");
const { createStore } = require("./store");
const { handleAudit, handleDecision } = require("./core");

function createBot({
  env = process.env,
  appFactory = (options) => new App(options),
  githubFactory = createGithubClient,
  storeFactory = createStore,
} = {}) {
  const config = loadConfig(env);
  const app = appFactory({
    token: config.slackBotToken,
    appToken: config.slackAppToken,
    socketMode: true,
    logLevel: LogLevel.INFO,
  });
  const github = githubFactory(config.githubToken);
  const store = storeFactory(config.auditDbPath);

  const actionHandler = (actionId) => async ({ ack, body, client, respond }) => {
    await ack();
    await handleDecision({ actionId, body, client, respond, config, github, store });
  };

  app.action("approve_pr", actionHandler("approve_pr"));
  app.action("reject_pr", actionHandler("reject_pr"));
  app.command("/audit", async ({ ack, body, respond }) => {
    await ack();
    await handleAudit({ body, respond, config, store });
  });
  app.error((error) => console.error(`Slack Bolt error: ${error.message}`));

  return { app, config, github, store };
}

async function startBot(options) {
  const bot = createBot(options);
  await bot.app.start();
  console.log("ChatOps approval bot connected with Slack Socket Mode.");
  return bot;
}

if (require.main === module) {
  startBot().catch((error) => {
    console.error(`ChatOps bot failed to start: ${error.message}`);
    process.exitCode = 1;
  });
}

module.exports = { createBot, startBot };