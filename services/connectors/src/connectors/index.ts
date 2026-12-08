import type { ConnectorDefinition } from "../framework/types.js";
import africasTalking from "./africas-talking-sms.js";
import airtable from "./airtable.js";
import cryptoHash from "./crypto-hash.js";
import csv from "./csv-parse.js";
import dateTime from "./date-time.js";
import github from "./github.js";
import gmail from "./gmail.js";
import googleDrive from "./google-drive.js";
import googleSheets from "./google-sheets.js";
import http from "./http.js";
import hubspot from "./hubspot.js";
import jira from "./jira.js";
import jsonTransform from "./json-transform.js";
import mpesa from "./mpesa-daraja.js";
import teams from "./microsoft-teams.js";
import mysql from "./mysql.js";
import agentA2a from "./agent-a2a.js";
import agentMcp from "./agent-mcp.js";
import agentOpenai from "./agent-openai.js";
import agentWebhook from "./agent-webhook.js";
import agentAgentcore from "./agent-agentcore.js";
import agentCopilot from "./agent-copilot-studio.js";
import agentVertex from "./agent-vertex.js";
import agentAgentspace from "./agent-agentspace.js";
import mssql from "./mssql.js";
import oracle from "./oracle.js";
import snowflake from "./snowflake.js";
import bigquery from "./bigquery.js";
import databricks from "./databricks.js";
import notion from "./notion.js";
import llm from "./openai-compatible.js";
import outlook from "./outlook-mail.js";
import pdf from "./pdf-extract.js";
import postgres from "./postgres.js";
import rss from "./rss.js";
import s3 from "./s3.js";
import salesforce from "./salesforce.js";
import sendgrid from "./sendgrid.js";
import slack from "./slack.js";
import smtp from "./smtp.js";
import imap from "./imap.js";
import stripe from "./stripe.js";
import twilio from "./twilio-sms.js";
import webScrape from "./web-scrape.js";
import webSearch from "./web-search.js";
import webhookResponse from "./webhook-response.js";
import whatsapp from "./whatsapp-cloud-api.js";

export const builtinConnectors: ConnectorDefinition[] = [
  http, webhookResponse, slack, teams, outlook, gmail, googleSheets, googleDrive, notion, jira, github, salesforce, hubspot,
  airtable, postgres, mysql, agentA2a, agentMcp, agentOpenai, agentWebhook, agentAgentcore, agentCopilot, agentVertex, agentAgentspace, mssql, oracle, snowflake, bigquery, databricks, llm, whatsapp, twilio, africasTalking, mpesa, stripe, sendgrid, smtp, imap, s3, rss, webScrape,
  webSearch, pdf, csv, jsonTransform, dateTime, cryptoHash,
];
