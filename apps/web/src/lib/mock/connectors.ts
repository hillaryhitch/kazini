import type { Connector } from "../types";

type Prop = { type: "string" | "number" | "integer" | "boolean" | "object" | "array"; description?: string; enum?: string[]; format?: string; default?: unknown; title?: string };
type Props = Record<string, Prop & { required?: boolean }>;

function schema(props: Props) {
  const required = Object.entries(props).filter(([, p]) => p.required).map(([k]) => k);
  const properties = Object.fromEntries(Object.entries(props).map(([k, { required: _r, ...p }]) => [k, p]));
  return { type: "object", properties, required };
}
function act(key: string, name: string, description: string, risk: "low" | "high", props: Props) {
  return { key, name, description, risk, inputSchema: schema(props) };
}
const none = { type: "none" as const, fields: [] };
const apiKey = (label = "API key") => ({ type: "api_key" as const, fields: [{ key: "apiKey", label, secret: true }] });
const bearer = { type: "bearer" as const, fields: [{ key: "token", label: "Access token", secret: true }] };
const oauth = { type: "oauth2" as const, fields: [{ key: "accessToken", label: "Access token", secret: true }, { key: "refreshToken", label: "Refresh token", secret: true }] };

export const CONNECTORS: Connector[] = ([
  // ---------------- Communication
  { key: "slack", name: "Slack", category: "Communication", icon: "slack", iconType: "simple-icons" as const, builtin: true, description: "Post messages, read channels and react in your Slack workspace.", auth: bearer, actions: [
    act("post_message", "Post message", "Send a message to a channel or user.", "high", { channel: { type: "string", description: "Channel name or ID, e.g. #fraud-ops", required: true }, text: { type: "string", description: "Message text (mrkdwn supported)", required: true }, threadTs: { type: "string", description: "Reply in thread" } }),
    act("list_channels", "List channels", "List public channels the bot can see.", "low", { limit: { type: "integer", default: 100 } }),
    act("read_history", "Read channel history", "Fetch recent messages from a channel.", "low", { channel: { type: "string", required: true }, limit: { type: "integer", default: 50 } }),
  ]},
  { key: "microsoft-teams", name: "Microsoft Teams", category: "Communication", icon: "microsoftteams", iconType: "simple-icons" as const, builtin: true, description: "Post adaptive cards to Teams channels via incoming webhook or Graph.", auth: oauth, actions: [
    act("post_message", "Post channel message", "Post a message to a Teams channel.", "high", { teamId: { type: "string", required: true }, channelId: { type: "string", required: true }, text: { type: "string", required: true } }),
    act("list_channels", "List channels", "List channels in a team.", "low", { teamId: { type: "string", required: true } }),
  ]},
  { key: "outlook-mail", name: "Outlook Mail", category: "Communication", icon: "microsoftoutlook", iconType: "simple-icons" as const, builtin: true, description: "Send and search mail through Microsoft Graph.", auth: oauth, actions: [
    act("send_mail", "Send email", "Send an email from the connected mailbox.", "high", { to: { type: "string", format: "email", required: true }, subject: { type: "string", required: true }, body: { type: "string", required: true }, cc: { type: "string" } }),
    act("search_mail", "Search mail", "Search the mailbox with a KQL query.", "low", { query: { type: "string", required: true }, top: { type: "integer", default: 25 } }),
  ]},
  { key: "gmail", name: "Gmail", category: "Communication", icon: "gmail", iconType: "simple-icons" as const, builtin: true, description: "Send, draft and search email in Google Workspace.", auth: oauth, actions: [
    act("send_email", "Send email", "Send an email on behalf of the connected account.", "high", { to: { type: "string", format: "email", required: true }, subject: { type: "string", required: true }, body: { type: "string", description: "Plain text or HTML", required: true }, cc: { type: "string" } }),
    act("create_draft", "Create draft", "Save a draft without sending.", "low", { to: { type: "string", required: true }, subject: { type: "string", required: true }, body: { type: "string", required: true } }),
    act("search", "Search messages", "Search with Gmail query syntax.", "low", { q: { type: "string", required: true }, maxResults: { type: "integer", default: 20 } }),
  ]},
  { key: "whatsapp-cloud-api", name: "WhatsApp Business", category: "Communication", icon: "whatsapp", iconType: "simple-icons" as const, builtin: true, description: "Send template and session messages through the WhatsApp Cloud API.", auth: bearer, actions: [
    act("send_template", "Send template message", "Send an approved template to a customer.", "high", { to: { type: "string", description: "MSISDN in E.164, e.g. +254712345678", required: true }, template: { type: "string", required: true }, language: { type: "string", enum: ["en", "sw"], default: "en" }, variables: { type: "array" } }),
    act("send_text", "Send session message", "Reply inside an open 24-hour session.", "high", { to: { type: "string", required: true }, text: { type: "string", required: true } }),
  ]},
  { key: "twilio-sms", name: "Twilio SMS", category: "Communication", icon: "twilio", iconType: "simple-icons" as const, builtin: true, description: "Send SMS globally with Twilio.", auth: { type: "basic", fields: [{ key: "username", label: "Account SID", secret: false }, { key: "password", label: "Auth token", secret: true }] }, actions: [
    act("send_sms", "Send SMS", "Send a text message.", "high", { to: { type: "string", required: true }, body: { type: "string", required: true }, from: { type: "string" } }),
  ]},
  { key: "africas-talking-sms", name: "Africa's Talking SMS", category: "Communication", icon: "📨", iconType: "emoji" as const, builtin: true, description: "Bulk and transactional SMS across African networks.", auth: { type: "api_key", fields: [{ key: "username", label: "Username", secret: false }, { key: "apiKey", label: "API key", secret: true }] }, actions: [
    act("send_sms", "Send SMS", "Send SMS to one or more recipients.", "high", { to: { type: "string", description: "Comma-separated MSISDNs", required: true }, message: { type: "string", required: true }, senderId: { type: "string", description: "Approved sender ID" } }),
    act("fetch_balance", "Fetch balance", "Return the account's SMS credit balance.", "low", {}),
  ]},
  { key: "sendgrid", name: "SendGrid", category: "Communication", icon: "🔷", iconType: "emoji" as const, builtin: true, description: "Transactional email at scale.", auth: apiKey(), actions: [
    act("send_email", "Send email", "Send a transactional email.", "high", { to: { type: "string", required: true }, from: { type: "string", required: true }, subject: { type: "string", required: true }, html: { type: "string", required: true } }),
  ]},
  { key: "smtp", name: "SMTP email", category: "Communication", icon: "📮", iconType: "emoji" as const, builtin: true, description: "Send email through any SMTP relay.", auth: { type: "basic", fields: [{ key: "host", label: "SMTP host", secret: false }, { key: "username", label: "Username", secret: false }, { key: "password", label: "Password", secret: true }] }, actions: [
    act("send", "Send email", "Send an email via SMTP.", "high", { to: { type: "string", required: true }, subject: { type: "string", required: true }, text: { type: "string", required: true } }),
  ]},

  // ---------------- Payments
  { key: "mpesa-daraja", name: "M-Pesa Daraja", category: "Payments", icon: "💸", iconType: "emoji" as const, builtin: true, description: "STK push, transaction status and C2B URL registration on Safaricom Daraja (sandbox by default).", auth: { type: "custom", fields: [{ key: "consumerKey", label: "Consumer key", secret: false }, { key: "consumerSecret", label: "Consumer secret", secret: true }, { key: "passkey", label: "Lipa na M-Pesa passkey", secret: true }, { key: "shortcode", label: "Business shortcode", secret: false }] }, actions: [
    act("stk_push", "STK push", "Prompt a customer to pay via M-Pesa on their phone.", "high", { phone: { type: "string", description: "2547XXXXXXXX", required: true }, amount: { type: "number", description: "Amount in KES", required: true }, accountReference: { type: "string", required: true }, description: { type: "string" } }),
    act("transaction_status", "Transaction status", "Query the status of an M-Pesa transaction.", "low", { transactionId: { type: "string", required: true } }),
    act("c2b_register", "Register C2B URLs", "Register confirmation and validation URLs for a paybill.", "high", { confirmationUrl: { type: "string", format: "uri", required: true }, validationUrl: { type: "string", format: "uri", required: true } }),
  ]},
  { key: "stripe", name: "Stripe", category: "Payments", icon: "stripe", iconType: "simple-icons" as const, builtin: true, description: "Customers, invoices and payment intents.", auth: apiKey("Secret key"), actions: [
    act("create_invoice", "Create invoice", "Draft an invoice for a customer.", "high", { customer: { type: "string", required: true }, amount: { type: "integer", description: "Minor units", required: true }, currency: { type: "string", default: "kes" } }),
    act("list_charges", "List charges", "List recent charges.", "low", { limit: { type: "integer", default: 20 } }),
    act("refund", "Refund charge", "Refund all or part of a charge.", "high", { charge: { type: "string", required: true }, amount: { type: "integer" } }),
  ]},

  // ---------------- Productivity
  { key: "google-sheets", name: "Google Sheets", category: "Productivity", icon: "googlesheets", iconType: "simple-icons" as const, builtin: true, description: "Read and append rows in spreadsheets.", auth: oauth, actions: [
    act("read_range", "Read range", "Read values from an A1 range.", "low", { spreadsheetId: { type: "string", required: true }, range: { type: "string", description: "e.g. Sheet1!A1:F200", required: true } }),
    act("append_rows", "Append rows", "Append rows to the end of a sheet.", "high", { spreadsheetId: { type: "string", required: true }, range: { type: "string", required: true }, values: { type: "array", required: true } }),
  ]},
  { key: "google-drive", name: "Google Drive", category: "Productivity", icon: "googledrive", iconType: "simple-icons" as const, builtin: true, description: "Search, read and upload files in Drive.", auth: oauth, actions: [
    act("search_files", "Search files", "Find files by name or content.", "low", { query: { type: "string", required: true } }),
    act("read_file", "Read file", "Export a Doc or download a file's text.", "low", { fileId: { type: "string", required: true } }),
    act("upload_file", "Upload file", "Create a file in a folder.", "high", { name: { type: "string", required: true }, folderId: { type: "string" }, content: { type: "string", required: true } }),
  ]},
  { key: "notion", name: "Notion", category: "Productivity", icon: "notion", iconType: "simple-icons" as const, builtin: true, description: "Query databases and create pages.", auth: bearer, actions: [
    act("query_database", "Query database", "Query a Notion database with filters.", "low", { databaseId: { type: "string", required: true }, filter: { type: "object" } }),
    act("create_page", "Create page", "Create a page in a database or under a parent page.", "high", { parentId: { type: "string", required: true }, title: { type: "string", required: true }, markdown: { type: "string" } }),
  ]},
  { key: "airtable", name: "Airtable", category: "Productivity", icon: "airtable", iconType: "simple-icons" as const, builtin: true, description: "Records in Airtable bases.", auth: bearer, actions: [
    act("list_records", "List records", "List records from a table.", "low", { baseId: { type: "string", required: true }, table: { type: "string", required: true }, filterByFormula: { type: "string" } }),
    act("create_record", "Create record", "Create a record.", "high", { baseId: { type: "string", required: true }, table: { type: "string", required: true }, fields: { type: "object", required: true } }),
  ]},

  // ---------------- Engineering
  { key: "jira", name: "Jira", category: "Engineering", icon: "jira", iconType: "simple-icons" as const, builtin: true, description: "Create and update issues, run JQL.", auth: { type: "basic", fields: [{ key: "username", label: "Atlassian email", secret: false }, { key: "password", label: "API token", secret: true }] }, actions: [
    act("create_issue", "Create issue", "Create an issue in a project.", "high", { project: { type: "string", description: "Project key, e.g. FRD", required: true }, summary: { type: "string", required: true }, description: { type: "string" }, issueType: { type: "string", enum: ["Task", "Bug", "Story", "Incident"], default: "Task" }, priority: { type: "string", enum: ["Highest", "High", "Medium", "Low"] } }),
    act("search", "Search issues", "Search with JQL.", "low", { jql: { type: "string", required: true }, maxResults: { type: "integer", default: 50 } }),
    act("transition_issue", "Transition issue", "Move an issue to another status.", "high", { issueKey: { type: "string", required: true }, transition: { type: "string", required: true } }),
  ]},
  { key: "github", name: "GitHub", category: "Engineering", icon: "github", iconType: "simple-icons" as const, builtin: true, description: "Issues, pull requests and repository contents.", auth: bearer, actions: [
    act("create_issue", "Create issue", "Open an issue in a repository.", "high", { repo: { type: "string", description: "owner/name", required: true }, title: { type: "string", required: true }, body: { type: "string" } }),
    act("get_file", "Get file", "Read a file at a ref.", "low", { repo: { type: "string", required: true }, path: { type: "string", required: true }, ref: { type: "string", default: "main" } }),
    act("list_pull_requests", "List pull requests", "List open pull requests.", "low", { repo: { type: "string", required: true }, state: { type: "string", enum: ["open", "closed", "all"], default: "open" } }),
  ]},
  { key: "http", name: "HTTP request", category: "Developer", icon: "🌐", iconType: "emoji" as const, builtin: true, description: "Call any HTTPS API. Private and metadata addresses are blocked.", auth: { type: "custom", fields: [{ key: "headerValue", label: "Authorization header", secret: true }] }, actions: [
    act("get", "GET", "Fetch a URL.", "low", { url: { type: "string", format: "uri", required: true }, headers: { type: "object" } }),
    act("request", "Send request", "Send a request with any method and body.", "high", { method: { type: "string", enum: ["POST", "PUT", "PATCH", "DELETE"], required: true }, url: { type: "string", format: "uri", required: true }, body: { type: "object" }, headers: { type: "object" } }),
  ]},
  { key: "webhook-response", name: "Webhook response", category: "Developer", icon: "↩️", iconType: "emoji" as const, builtin: true, description: "Reply to the caller of a webhook-triggered workflow.", auth: none, actions: [
    act("respond", "Respond", "Send the HTTP response.", "low", { status: { type: "integer", default: 200 }, body: { type: "object" } }),
  ]},
  { key: "openai-compatible", name: "LLM completion", category: "AI", icon: "openai", iconType: "simple-icons" as const, builtin: true, description: "One-off completion through the LiteLLM gateway, metered to the workflow.", auth: none, actions: [
    act("complete", "Complete", "Run a single prompt.", "low", { prompt: { type: "string", required: true }, system: { type: "string" }, temperature: { type: "number", default: 0.2 } }),
  ]},

  // ---------------- CRM
  { key: "salesforce", name: "Salesforce", category: "CRM", icon: "salesforce", iconType: "simple-icons" as const, builtin: true, description: "Query and update CRM records with SOQL.", auth: oauth, actions: [
    act("soql_query", "SOQL query", "Run a read-only SOQL query.", "low", { query: { type: "string", required: true } }),
    act("update_record", "Update record", "Update fields on a record.", "high", { object: { type: "string", enum: ["Account", "Contact", "Opportunity", "Case", "Lead"], required: true }, id: { type: "string", required: true }, fields: { type: "object", required: true } }),
    act("create_record", "Create record", "Create a record.", "high", { object: { type: "string", required: true }, fields: { type: "object", required: true } }),
  ]},
  { key: "hubspot", name: "HubSpot", category: "CRM", icon: "hubspot", iconType: "simple-icons" as const, builtin: true, description: "Contacts, companies, deals and notes.", auth: bearer, actions: [
    act("search_contacts", "Search contacts", "Search contacts by property.", "low", { query: { type: "string", required: true } }),
    act("create_note", "Create note", "Log a note against a record.", "high", { objectId: { type: "string", required: true }, body: { type: "string", required: true } }),
  ]},

  // ---------------- Data
  ...[
    { key: "postgres", name: "PostgreSQL", icon: "postgresql", fields: [{ key: "host", label: "Host", secret: false }, { key: "port", label: "Port", secret: false, optional: true }, { key: "database", label: "Database", secret: false }, { key: "user", label: "User (use a read-only role)", secret: false }, { key: "password", label: "Password", secret: true }, { key: "connectionString", label: "Or a full connection string", secret: true, optional: true }], ph: "$1, $2" },
    { key: "mysql", name: "MySQL", icon: "mysql", fields: [{ key: "host", label: "Host", secret: false }, { key: "port", label: "Port", secret: false, optional: true }, { key: "database", label: "Database", secret: false }, { key: "user", label: "User (use a read-only role)", secret: false }, { key: "password", label: "Password", secret: true }, { key: "connectionString", label: "Or a full connection string", secret: true, optional: true }], ph: "?" },
    { key: "mssql", name: "Microsoft SQL Server", icon: "microsoftsqlserver", fields: [{ key: "host", label: "Host", secret: false }, { key: "port", label: "Port", secret: false, optional: true }, { key: "database", label: "Database", secret: false }, { key: "user", label: "User (use a read-only role)", secret: false }, { key: "password", label: "Password", secret: true }, { key: "connectionString", label: "Or a full connection string", secret: true, optional: true }], ph: "?" },
    { key: "oracle", name: "Oracle Database", icon: "oracle", fields: [{ key: "connectionString", label: "Connection string oracle://…", secret: true }], ph: "?" },
    { key: "snowflake", name: "Snowflake", icon: "snowflake", fields: [{ key: "account", label: "Account identifier", secret: false }, { key: "token", label: "Programmatic access token", secret: true }], ph: "?" },
    { key: "bigquery", name: "Google BigQuery", icon: "googlebigquery", fields: [{ key: "projectId", label: "Project id", secret: false }, { key: "serviceAccountJson", label: "Service account key (JSON)", secret: true }], ph: "?" },
    { key: "databricks", name: "Databricks SQL", icon: "databricks", fields: [{ key: "host", label: "Workspace host", secret: false }, { key: "token", label: "Personal access token", secret: true }, { key: "warehouseId", label: "SQL warehouse id", secret: false }], ph: "?" },
  ].map((d) => ({
    key: d.key, name: d.name, category: "database", icon: d.icon, iconType: "simple-icons" as const, builtin: true,
    description: `Query ${d.name} read-only by default (1000-row cap, 30 s timeout). Writes are a separate action that needs approval.`,
    auth: { type: "custom", fields: d.fields }, actions: [
      act("query", "Read-only query", `Execute one SELECT with ${d.ph} parameters.`, "low", { sql: { type: "string", description: "SELECT only", required: true }, params: { type: "array" } }),
      act("execute", "Write (needs approval)", "Run ONE INSERT/UPDATE/DELETE (UPDATE and DELETE need a WHERE clause).", "high", { sql: { type: "string", required: true }, params: { type: "array" } }),
    ],
  })),
  ...[
    { key: "agent-a2a", name: "Agent2Agent (A2A) agent", icon: "🤝" }, { key: "agent-mcp", name: "MCP server agent", icon: "🔌" }, { key: "agent-openai", name: "OpenAI-compatible agent", icon: "🧩" },
    { key: "agent-webhook", name: "HTTP webhook agent", icon: "🪝" }, { key: "agent-agentcore", name: "AWS Bedrock AgentCore agent", icon: "☁️" },
    { key: "agent-copilot-studio", name: "Microsoft Copilot Studio agent", icon: "🪟" }, { key: "agent-vertex", name: "Google Vertex AI Agent Engine agent", icon: "🔷" }, { key: "agent-agentspace", name: "Google Agentspace (Gemini Enterprise) agent", icon: "🔶" },
  ].map((d) => ({
    key: d.key, name: d.name, category: "agent-source", icon: d.icon, iconType: "emoji" as const, builtin: true,
    description: "Used by imported agents. Created when you import an agent from Hire talent.",
    auth: { type: "custom", fields: [{ key: "token", label: "Token", secret: true }] }, actions: [
      act("describe", "Test connection", "Check that the agent answers.", "low", {}), act("invoke", "Send task", "Send a task and return the reply.", "low", { task: { type: "string", required: true } }),
    ],
  })),
  { key: "s3", name: "Amazon S3", category: "Data", icon: "amazons3", iconType: "simple-icons" as const, builtin: true, description: "Read and write objects in S3-compatible storage.", auth: { type: "custom", fields: [{ key: "accessKeyId", label: "Access key ID", secret: false }, { key: "secretAccessKey", label: "Secret access key", secret: true }, { key: "region", label: "Region", secret: false }] }, actions: [
    act("get_object", "Get object", "Read an object.", "low", { bucket: { type: "string", required: true }, key: { type: "string", required: true } }),
    act("put_object", "Put object", "Write an object.", "high", { bucket: { type: "string", required: true }, key: { type: "string", required: true }, body: { type: "string", required: true } }),
  ]},
  { key: "csv-parse", name: "CSV parse", category: "Data", icon: "🧾", iconType: "emoji" as const, builtin: true, description: "Parse CSV text into rows.", auth: none, actions: [
    act("parse", "Parse CSV", "Convert CSV to JSON rows.", "low", { csv: { type: "string", required: true }, delimiter: { type: "string", default: "," }, header: { type: "boolean", default: true } }),
  ]},
  { key: "json-transform", name: "JSON transform", category: "Data", icon: "🔧", iconType: "emoji" as const, builtin: true, description: "Pick, rename and reshape JSON with path expressions.", auth: none, actions: [
    act("transform", "Transform", "Apply a mapping to the input.", "low", { input: { type: "object", required: true }, mapping: { type: "object", required: true } }),
  ]},
  { key: "pdf-extract", name: "PDF extract", category: "Data", icon: "📄", iconType: "emoji" as const, builtin: true, description: "Extract text and tables from PDFs.", auth: none, actions: [
    act("extract", "Extract text", "Extract text from a PDF URL or base64 file.", "low", { url: { type: "string", format: "uri" }, maxPages: { type: "integer", default: 50 } }),
  ]},

  // ---------------- Web
  { key: "web-search", name: "Web search", category: "Web", icon: "🔎", iconType: "emoji" as const, builtin: true, description: "Search the public web and news.", auth: none, actions: [
    act("search", "Search", "Return ranked results with snippets.", "low", { query: { type: "string", required: true }, count: { type: "integer", default: 8 }, freshness: { type: "string", enum: ["day", "week", "month", "any"], default: "any" } }),
  ]},
  { key: "web-scrape", name: "Web page reader", category: "Web", icon: "🕸️", iconType: "emoji" as const, builtin: true, description: "Fetch a page and return clean readable text.", auth: none, actions: [
    act("read", "Read page", "Fetch and extract the main content.", "low", { url: { type: "string", format: "uri", required: true } }),
  ]},
  { key: "rss", name: "RSS feeds", category: "Web", icon: "rss", iconType: "simple-icons" as const, builtin: true, description: "Read items from RSS and Atom feeds.", auth: none, actions: [
    act("read_feed", "Read feed", "Fetch the latest feed items.", "low", { url: { type: "string", format: "uri", required: true }, limit: { type: "integer", default: 20 } }),
  ]},

  // ---------------- Utilities
  { key: "date-time", name: "Date & time", category: "Utilities", icon: "🗓️", iconType: "emoji" as const, builtin: true, description: "Format, parse and shift dates in Africa/Nairobi or any zone.", auth: none, actions: [
    act("format", "Format date", "Format a date.", "low", { date: { type: "string", required: true }, format: { type: "string", default: "yyyy-MM-dd" }, timezone: { type: "string", default: "Africa/Nairobi" } }),
    act("add", "Add duration", "Shift a date by a duration.", "low", { date: { type: "string", required: true }, amount: { type: "integer", required: true }, unit: { type: "string", enum: ["minutes", "hours", "days", "weeks", "months"], required: true } }),
  ]},
  { key: "crypto-hash", name: "Hash & HMAC", category: "Utilities", icon: "🔐", iconType: "emoji" as const, builtin: true, description: "SHA-256 hashes and HMAC signatures.", auth: none, actions: [
    act("hash", "Hash", "Compute a hash of the input.", "low", { value: { type: "string", required: true }, algorithm: { type: "string", enum: ["sha256", "sha512"], default: "sha256" } }),
  ]},
] as Connector[]).sort((a, b) => a.key.localeCompare(b.key));
