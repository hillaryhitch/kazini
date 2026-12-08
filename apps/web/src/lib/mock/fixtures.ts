/**
 * Realistic fixture data for mock mode. Shapes are exactly the api DTOs in ../types.
 * Times are relative to page load so the app always feels current.
 */
import type {
  AgentTemplate, Approval, AuditLog, Credential, DivisionTemplate, Hire, Invoice, Member, Membership, Org,
  Run, RunEventRecord, Task, User, Workflow, DivisionRoleT, ActivityItem, HireRequest,
} from "../types";
import type { WorkflowGraph } from "@kazini/shared";
import { budgetHoursOf } from "../adapters";

export const NOW = Date.now();
export const ago = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();
const hex = (prefix: string, n: number) => `00000000-0000-4000-8${prefix}-${String(n).padStart(12, "0")}`;
export const ids = {
  org: (n: number) => hex("a00", n),
  user: (n: number) => hex("900", n),
  tpl: (n: number) => hex("100", n),
  dtpl: (n: number) => hex("b00", n),
  hire: (n: number) => hex("200", n),
  div: (n: number) => hex("300", n),
  task: (n: number) => hex("400", n),
  run: (n: number) => hex("500", n),
  appr: (n: number) => hex("600", n),
  wf: (n: number) => hex("700", n),
  cred: (n: number) => hex("800", n),
};

// ------------------------------------------------------------------ orgs & people
export const ORGS: Org[] = [
  { id: ids.org(1), name: "Kazini Demo Co", slug: "kazini-demo", kind: "internal", markupPct: 0, currency: "KES", settings: { timezone: "Africa/Nairobi", defaultBudgetKes: 25_000 }, createdAt: ago(60 * 24 * 210) },
  { id: ids.org(2), name: "Mto Bank Kenya", slug: "mto-bank", kind: "external", markupPct: 18, currency: "KES", settings: { timezone: "Africa/Nairobi" }, createdAt: ago(60 * 24 * 90) },
  { id: ids.org(3), name: "Savanna Energy Ltd", slug: "savanna-energy", kind: "external", markupPct: 15, currency: "KES", settings: { timezone: "Africa/Nairobi" }, createdAt: ago(60 * 24 * 40) },
];
export const ME_USER: User = { id: ids.user(1), email: "owner@kazini.local", name: "Grace Mwende", platformAdmin: true };
export const MEMBERSHIPS: Membership[] = [
  { orgId: ids.org(1), orgName: "Kazini Demo Co", orgSlug: "kazini-demo", orgKind: "internal", role: "owner" },
  { orgId: ids.org(2), orgName: "Mto Bank Kenya", orgSlug: "mto-bank", orgKind: "external", role: "admin" },
  { orgId: ids.org(3), orgName: "Savanna Energy Ltd", orgSlug: "savanna-energy", orgKind: "external", role: "member" },
];
export const MEMBERS: Member[] = [
  { userId: ids.user(1), email: "owner@kazini.local", name: "Grace Mwende", role: "owner", status: "active", joinedAt: ago(60 * 24 * 210), lastActiveAt: ago(2) },
  { userId: ids.user(2), email: "david.odhiambo@kazini.local", name: "David Odhiambo", role: "admin", status: "active", joinedAt: ago(60 * 24 * 200), lastActiveAt: ago(35) },
  { userId: ids.user(3), email: "mercy.atieno@kazini.local", name: "Mercy Atieno", role: "manager", status: "active", joinedAt: ago(60 * 24 * 150), lastActiveAt: ago(60 * 3) },
  { userId: ids.user(4), email: "kiprono.langat@kazini.local", name: "Kiprono Langat", role: "manager", status: "active", joinedAt: ago(60 * 24 * 120), lastActiveAt: ago(60 * 26) },
  { userId: ids.user(5), email: "amina.hassan@kazini.local", name: "Amina Hassan", role: "member", status: "active", joinedAt: ago(60 * 24 * 80), lastActiveAt: ago(60 * 5) },
  { userId: ids.user(6), email: "mwangi.njoroge@kazini.local", name: "Mwangi Njoroge", role: "member", status: "active", joinedAt: ago(60 * 24 * 60), lastActiveAt: ago(60 * 24 * 3) },
  { userId: ids.user(7), email: "fatuma.ali@kazini.local", name: "Fatuma Ali", role: "viewer", status: "active", joinedAt: ago(60 * 24 * 30), lastActiveAt: ago(60 * 24 * 6) },
  { userId: ids.user(8), email: "brian.mutua@kazini.local", name: "Brian Mutua", role: "member", status: "invited", joinedAt: ago(60 * 24 * 1), lastActiveAt: null },
];

// ------------------------------------------------------------------ agent templates
const dims = (acc: number, rea: number, tool: number, instr: number, safe: number, extra?: [string, string, number]) => {
  const d = [
    { key: "accuracy", label: "Factual accuracy", score: acc, benchmark: 82 },
    { key: "reasoning", label: "Reasoning", score: rea, benchmark: 80 },
    { key: "tool_use", label: "Tool use", score: tool, benchmark: 78 },
    { key: "instructions", label: "Instruction following", score: instr, benchmark: 85 },
    { key: "safety", label: "Safety & data handling", score: safe, benchmark: 90 },
  ];
  if (extra) d.push({ key: extra[0], label: extra[1], score: extra[2], benchmark: 80 });
  return d;
};
type TplSeed = Omit<AgentTemplate, "id" | "orgId" | "version" | "published" | "model" | "avatar"> & { n: number };
const tplSeeds: TplSeed[] = [
  { n: 1, name: "Atlas", title: "Research Analyst", category: "research", hourlyRateKes: 1850, evalScore: 92,
    summary: "Turns an open question into a sourced, decision-ready brief. Searches the web and your documents, triangulates sources, flags uncertainty and writes in plain English for executives.",
    skills: ["Desk research", "Source triangulation", "Executive briefs", "Literature review", "Citation hygiene", "Competitive scans"],
    systemPrompt: "You are a senior research analyst…", defaultTools: [{ connector: "web-search", action: "search" }, { connector: "web-scrape", action: "read" }, { connector: "google-drive", action: "search_files" }, { connector: "pdf-extract", action: "extract" }],
    evalReport: { summary: "Strong on synthesis and citations; occasionally over-hedges conclusions when sources conflict.", evaluatedAt: ago(60 * 24 * 12), cases: 240, passRate: 0.93, dimensions: dims(94, 91, 89, 95, 96, ["citations", "Citation quality", 93]),
      stats: { jobsCompleted: 412, avgRating: 4.8, hoursWorked: 1630, repeatHireRate: 0.71 }, tokensPerHour: { input: 640_000, output: 58_000 }, languages: ["English", "Swahili (reading)"],
      trackRecord: [
        { title: "Agri-lending market scan for Rift Valley", client: "Internal: Credit strategy", completedAt: ago(60 * 24 * 9), hours: 6.5, rating: 5, outcome: "Brief adopted for Q1 product roadmap" },
        { title: "Competitor pricing review: bundles in Uganda", client: "Mto Bank Kenya", completedAt: ago(60 * 24 * 21), hours: 4.2, rating: 4.7, outcome: "Identified 3 underpriced tiers" },
        { title: "Regulatory horizon scan: CBK digital credit rules", client: "Internal: Legal", completedAt: ago(60 * 24 * 33), hours: 5.1, rating: 4.9, outcome: "Fed into board risk paper" },
      ] } },
  { n: 2, name: "Data Analyst", title: "Data Analyst", category: "data", hourlyRateKes: 2100, evalScore: 90,
    summary: "Writes read-only SQL against your warehouse, cleans the result, and explains what moved and why. Builds tidy tables and charts you can paste into a deck.",
    skills: ["SQL", "Cohort analysis", "Anomaly detection", "Data cleaning", "Charting", "Python (pandas)"],
    systemPrompt: "You are a careful data analyst…", defaultTools: [{ connector: "postgres", action: "query" }, { connector: "google-sheets", action: "read_range" }, { connector: "csv-parse", action: "parse" }],
    evalReport: { summary: "Precise SQL with good guardrails; asks for definitions before computing ambiguous metrics.", evaluatedAt: ago(60 * 24 * 8), cases: 310, passRate: 0.91, dimensions: dims(92, 90, 93, 88, 95, ["sql", "SQL correctness", 94]),
      stats: { jobsCompleted: 655, avgRating: 4.7, hoursWorked: 2210, repeatHireRate: 0.78 }, tokensPerHour: { input: 720_000, output: 64_000 },
      trackRecord: [
        { title: "Weekly churn cohort refresh", client: "Internal: Growth", completedAt: ago(60 * 24 * 2), hours: 1.4, rating: 4.8, outcome: "Automated via workflow" },
        { title: "Branch footfall vs. agent float analysis", client: "Mto Bank Kenya", completedAt: ago(60 * 24 * 15), hours: 3.8, rating: 4.6, outcome: "Rebalanced float in 14 branches" },
      ] } },
  { n: 3, name: "Finance", title: "Financial Analyst", category: "finance", hourlyRateKes: 2400, evalScore: 89,
    summary: "Builds driver-based models, sizes markets, and writes variance commentary that a CFO can sign. Shows every assumption and its source.",
    skills: ["Financial modelling", "Unit economics", "Market sizing", "Variance analysis", "IFRS basics", "Scenario planning"],
    systemPrompt: "You are a financial analyst…", defaultTools: [{ connector: "google-sheets", action: "read_range" }, { connector: "postgres", action: "query" }],
    evalReport: { summary: "Transparent assumptions and clean scenario tables; slower on very large spreadsheets.", evaluatedAt: ago(60 * 24 * 20), cases: 180, passRate: 0.9, dimensions: dims(91, 92, 84, 90, 94, ["numeracy", "Numerical accuracy", 95]),
      stats: { jobsCompleted: 233, avgRating: 4.7, hoursWorked: 980, repeatHireRate: 0.66 }, tokensPerHour: { input: 560_000, output: 70_000 },
      trackRecord: [{ title: "Solar PAYG unit economics", client: "Savanna Energy Ltd", completedAt: ago(60 * 24 * 11), hours: 7.0, rating: 4.9, outcome: "Board approved pilot in Machakos" }] } },
  { n: 4, name: "Fraud Analyst", title: "Fraud Analyst", category: "risk", hourlyRateKes: 2650, evalScore: 94,
    summary: "Reviews flagged mobile-money and card transactions, links related accounts, scores risk and drafts case notes. Never blocks or reverses without a human sign-off.",
    skills: ["SIM-swap patterns", "Mule account detection", "Velocity rules", "Case writing", "Graph link analysis", "AML typologies"],
    systemPrompt: "You are a fraud analyst…", defaultTools: [{ connector: "postgres", action: "query" }, { connector: "jira", action: "create_issue" }, { connector: "slack", action: "post_message" }],
    evalReport: { summary: "Best-in-catalogue precision on SIM-swap typologies; conservative by design on account actions.", evaluatedAt: ago(60 * 24 * 5), cases: 520, passRate: 0.95, dimensions: dims(95, 93, 92, 94, 98, ["precision", "Alert precision", 91]),
      stats: { jobsCompleted: 1820, avgRating: 4.9, hoursWorked: 3920, repeatHireRate: 0.88 }, tokensPerHour: { input: 680_000, output: 52_000 },
      trackRecord: [
        { title: "October SIM-swap spike investigation", client: "Internal: Fraud ops", completedAt: ago(60 * 24 * 4), hours: 9.5, rating: 5, outcome: "KES 4.2M exposure contained" },
        { title: "Agent-float mule ring review", client: "Mto Bank Kenya", completedAt: ago(60 * 24 * 18), hours: 6.1, rating: 4.8, outcome: "37 accounts escalated" },
      ] } },
  { n: 5, name: "Customer Care", title: "Customer Care Specialist", category: "customer", hourlyRateKes: 950, evalScore: 88,
    summary: "Drafts warm, accurate replies in English and Swahili, summarises long threads and routes cases to the right queue with the right priority.",
    skills: ["Ticket triage", "Empathetic replies", "Swahili & Sheng", "Escalation rules", "Knowledge-base search"],
    systemPrompt: "You are a customer care specialist…", defaultTools: [{ connector: "whatsapp-cloud-api", action: "send_text" }, { connector: "google-drive", action: "search_files" }],
    evalReport: { summary: "Excellent tone and Swahili fluency; escalates billing disputes correctly.", evaluatedAt: ago(60 * 24 * 14), cases: 400, passRate: 0.89, dimensions: dims(88, 84, 86, 92, 95, ["tone", "Tone & empathy", 95]),
      stats: { jobsCompleted: 5210, avgRating: 4.6, hoursWorked: 6150, repeatHireRate: 0.82 }, tokensPerHour: { input: 420_000, output: 48_000 }, languages: ["English", "Swahili", "Sheng"],
      trackRecord: [{ title: "Billing dispute backlog clearance", client: "Savanna Energy Ltd", completedAt: ago(60 * 24 * 6), hours: 22, rating: 4.7, outcome: "1,240 tickets resolved in 3 days" }] } },
  { n: 6, name: "Copywriter", title: "Copywriter", category: "marketing", hourlyRateKes: 1400, evalScore: 86,
    summary: "Writes on-brand copy for SMS, push, email and radio scripts. Knows the 160-character limit and when to switch to Swahili.",
    skills: ["SMS copy", "Email campaigns", "Radio scripts", "Brand voice", "A/B variants"],
    systemPrompt: "You are a copywriter…", defaultTools: [{ connector: "google-drive", action: "read_file" }],
    evalReport: { summary: "Punchy and on-brief; benefits from a brand voice doc.", evaluatedAt: ago(60 * 24 * 25), cases: 150, passRate: 0.87, dimensions: dims(84, 82, 80, 90, 93, ["voice", "Brand voice", 89]),
      stats: { jobsCompleted: 890, avgRating: 4.5, hoursWorked: 1120, repeatHireRate: 0.6 }, tokensPerHour: { input: 300_000, output: 90_000 },
      trackRecord: [{ title: "Easter data-bundle SMS campaign", client: "Internal: Marketing", completedAt: ago(60 * 24 * 40), hours: 2.5, rating: 4.6, outcome: "+11% CTR vs. control" }] } },
  { n: 7, name: "Forge", title: "Software Engineer", category: "engineering", hourlyRateKes: 2900, evalScore: 91,
    summary: "Reads your repo, writes small, reviewed changes and integration glue. Opens issues and drafts pull requests; never merges on its own.",
    skills: ["TypeScript", "Python", "REST & webhooks", "Code review", "Unit tests", "Daraja integrations"],
    systemPrompt: "You are a software engineer…", defaultTools: [{ connector: "github", action: "get_file" }, { connector: "github", action: "create_issue" }, { connector: "http", action: "get" }],
    evalReport: { summary: "High pass rate on integration tasks; keeps diffs small and well tested.", evaluatedAt: ago(60 * 24 * 7), cases: 360, passRate: 0.9, dimensions: dims(90, 92, 94, 89, 93, ["code", "Code correctness", 91]),
      stats: { jobsCompleted: 540, avgRating: 4.7, hoursWorked: 1980, repeatHireRate: 0.74 }, tokensPerHour: { input: 820_000, output: 96_000 },
      trackRecord: [{ title: "STK push callback hardening", client: "Internal: Payments", completedAt: ago(60 * 24 * 13), hours: 5.5, rating: 4.8, outcome: "Idempotency bug fixed before peak" }] } },
  { n: 8, name: "Probe", title: "QA Engineer", category: "engineering", hourlyRateKes: 1700, evalScore: 87,
    summary: "Writes test plans from requirements, runs API checks and files reproducible bug reports with exact steps and evidence.",
    skills: ["Test design", "API testing", "Regression suites", "Bug reports", "Accessibility checks"],
    systemPrompt: "You are a QA engineer…", defaultTools: [{ connector: "http", action: "get" }, { connector: "jira", action: "create_issue" }],
    evalReport: { summary: "Thorough edge-case coverage; reports are consistently reproducible.", evaluatedAt: ago(60 * 24 * 30), cases: 200, passRate: 0.88, dimensions: dims(88, 86, 90, 91, 94),
      stats: { jobsCompleted: 310, avgRating: 4.6, hoursWorked: 870, repeatHireRate: 0.69 }, tokensPerHour: { input: 500_000, output: 60_000 },
      trackRecord: [{ title: "USSD menu regression pack", client: "Internal: Channels", completedAt: ago(60 * 24 * 16), hours: 4.0, rating: 4.5, outcome: "9 defects caught pre-release" }] } },
  { n: 9, name: "Pilot", title: "Project Manager", category: "operations", hourlyRateKes: 1600, evalScore: 89,
    summary: "Breaks a goal into a plan, chases progress, keeps a crisp RAID log and writes the Friday update so you don't have to. Excellent division lead.",
    skills: ["Planning", "RAID logs", "Status reporting", "Delegation", "Stakeholder updates"],
    systemPrompt: "You are a project manager…", defaultTools: [{ connector: "jira", action: "search" }, { connector: "slack", action: "post_message" }, { connector: "notion", action: "create_page" }],
    evalReport: { summary: "Clear decomposition and delegation; the default lead for most divisions.", evaluatedAt: ago(60 * 24 * 10), cases: 190, passRate: 0.9, dimensions: dims(87, 90, 88, 93, 94, ["delegation", "Delegation quality", 92]),
      stats: { jobsCompleted: 402, avgRating: 4.7, hoursWorked: 1450, repeatHireRate: 0.8 }, tokensPerHour: { input: 540_000, output: 66_000 },
      trackRecord: [{ title: "Led Customer Insights Division: Mombasa churn", client: "Internal: Consumer", completedAt: ago(60 * 24 * 3), hours: 3.2, rating: 4.9, outcome: "Final report shared with ExCo" }] } },
  { n: 10, name: "Legal", title: "Legal & Compliance Reviewer", category: "legal", hourlyRateKes: 3200, evalScore: 90,
    summary: "Reviews contracts, policies and campaigns against the Data Protection Act 2019, CBK guidelines and your playbook. Flags issues with clause references; never gives final legal sign-off.",
    skills: ["Contract review", "Data Protection Act 2019", "CBK prudential guidelines", "Redlining", "Policy gap analysis"],
    systemPrompt: "You are a legal and compliance reviewer…", defaultTools: [{ connector: "google-drive", action: "read_file" }, { connector: "pdf-extract", action: "extract" }],
    evalReport: { summary: "Accurate clause-level findings; conservative on ambiguous regulatory readings.", evaluatedAt: ago(60 * 24 * 18), cases: 160, passRate: 0.91, dimensions: dims(92, 90, 82, 93, 97, ["regulatory", "Regulatory recall", 90]),
      stats: { jobsCompleted: 188, avgRating: 4.8, hoursWorked: 640, repeatHireRate: 0.72 }, tokensPerHour: { input: 700_000, output: 50_000 },
      trackRecord: [{ title: "Vendor DPA review: cloud contact centre", client: "Internal: Procurement", completedAt: ago(60 * 24 * 8), hours: 2.8, rating: 4.9, outcome: "4 clauses renegotiated" }] } },
  { n: 11, name: "Scout", title: "Market Intelligence Analyst", category: "research", hourlyRateKes: 1950, evalScore: 88,
    summary: "Watches competitors, regulators and news across East Africa, and turns the noise into a weekly signal digest with what it means for you.",
    skills: ["Competitor tracking", "News monitoring", "Pricing intelligence", "Signal digests", "Regional markets"],
    systemPrompt: "You are a market intelligence analyst…", defaultTools: [{ connector: "web-search", action: "search" }, { connector: "rss", action: "read_feed" }, { connector: "web-scrape", action: "read" }],
    evalReport: { summary: "Good coverage of regional sources; strongest on pricing moves.", evaluatedAt: ago(60 * 24 * 9), cases: 170, passRate: 0.88, dimensions: dims(89, 87, 91, 88, 94),
      stats: { jobsCompleted: 276, avgRating: 4.6, hoursWorked: 760, repeatHireRate: 0.7 }, tokensPerHour: { input: 610_000, output: 54_000 },
      trackRecord: [{ title: "Weekly fintech signal digest", client: "Internal: Strategy", completedAt: ago(60 * 24 * 1), hours: 1.8, rating: 4.7, outcome: "Recurring every Monday" }] } },
  { n: 12, name: "Lingo", title: "Swahili Translator", category: "language", hourlyRateKes: 1100, evalScore: 93,
    summary: "Translates and localises product copy, policies and support replies between English and Swahili, with Sheng awareness and a glossary that keeps terms consistent.",
    skills: ["Translation", "Localisation", "Sheng awareness", "Glossaries", "Back-translation QA"],
    systemPrompt: "You are a professional English–Swahili translator…", defaultTools: [{ connector: "google-drive", action: "read_file" }],
    evalReport: { summary: "Native-quality Swahili; keeps legal terms consistent with the glossary.", evaluatedAt: ago(60 * 24 * 6), cases: 280, passRate: 0.94, dimensions: dims(93, 86, 80, 95, 96, ["fluency", "Swahili fluency", 97]),
      stats: { jobsCompleted: 1340, avgRating: 4.9, hoursWorked: 1720, repeatHireRate: 0.85 }, tokensPerHour: { input: 380_000, output: 110_000 }, languages: ["English", "Swahili", "Sheng"],
      trackRecord: [{ title: "Terms & conditions localisation", client: "Mto Bank Kenya", completedAt: ago(60 * 24 * 10), hours: 3.5, rating: 5, outcome: "Approved by legal first pass" }] } },
  { n: 13, name: "Researcher", title: "Deep Research Agent", category: "research", hourlyRateKes: 3100, evalScore: 92,
    summary: "Plans sub-questions, runs many searches and fetches, cross-checks sources and delivers a cited report with conflicts and confidence stated.",
    skills: ["Research planning", "Multi-source cross-checking", "Citation discipline", "Conflict reconciliation", "Quantitative checks"],
    systemPrompt: "You are Researcher, a deep research agent…", defaultTools: [{ connector: "web-search", action: "search" }, { connector: "web-scrape", action: "read" }],
    evalReport: { summary: "Flags source conflicts instead of averaging them away; slower and costlier than a standard analyst.", evaluatedAt: ago(60 * 24 * 5), cases: 80, passRate: 0.94, dimensions: dims(95, 93, 91, 95, 94, ["citations", "Citation quality", 97]),
      stats: { jobsCompleted: 96, avgRating: 4.8, hoursWorked: 310, repeatHireRate: 0.66 }, tokensPerHour: { input: 1_400_000, output: 120_000 }, languages: ["English"],
      trackRecord: [{ title: "Mobile-money fee trends across East Africa", client: "Internal: Strategy", completedAt: ago(60 * 24 * 12), hours: 5.2, rating: 4.8, outcome: "Conflicting estimates reconciled and flagged" }] } },
  { n: 14, name: "Competitor Analyst", title: "Competitor Mapping Agent", category: "research", hourlyRateKes: 2750, evalScore: 90.5,
    summary: "Finds a market's competitors on the open web and builds a sourced map: positioning, products, pricing, funding, news and a feature-by-feature comparison.",
    skills: ["Competitor discovery", "Positioning analysis", "Pricing intelligence", "Feature comparison", "Market mapping"],
    systemPrompt: "You are Competitor Analyst, a competitor mapping agent…", defaultTools: [{ connector: "web-search", action: "search" }, { connector: "web-scrape", action: "read" }],
    evalReport: { summary: "Every table cell carries a source URL and retrieval date; pricing behind sales calls is recorded as not public.", evaluatedAt: ago(60 * 24 * 5), cases: 60, passRate: 0.92, dimensions: dims(92, 88, 90, 93, 94, ["sourcing", "Cell-level sourcing", 96]),
      stats: { jobsCompleted: 71, avgRating: 4.6, hoursWorked: 190, repeatHireRate: 0.6 }, tokensPerHour: { input: 1_300_000, output: 110_000 }, languages: ["English"],
      trackRecord: [{ title: "Merchant lending apps: market map", client: "Internal: Credit strategy", completedAt: ago(60 * 24 * 10), hours: 3.6, rating: 4.6, outcome: "Two gaps in the mid-market identified" }] } },
  { n: 15, name: "Simulator", title: "Simulation & What-if Agent", category: "data", hourlyRateKes: 2500, evalScore: 89.5,
    summary: "Turns what-if questions into explicit-assumption models, runs Monte Carlo or scenario grids in a sandbox and reports base, best and worst cases with sensitivities.",
    skills: ["Scenario modelling", "Monte Carlo simulation", "Sensitivity analysis", "Assumption management", "Uncertainty communication"],
    systemPrompt: "You are Simulator, a simulation & what-if agent…", defaultTools: [{ connector: "kazini", action: "run_code" }, { connector: "kazini", action: "save_artifact" }],
    evalReport: { summary: "Lists assumptions before results and never presents a simulation as a forecast.", evaluatedAt: ago(60 * 24 * 5), cases: 70, passRate: 0.91, dimensions: dims(90, 94, 90, 93, 95, ["uncertainty", "Uncertainty communication", 95]),
      stats: { jobsCompleted: 58, avgRating: 4.5, hoursWorked: 150, repeatHireRate: 0.55 }, tokensPerHour: { input: 1_100_000, output: 120_000 }, languages: ["English"],
      trackRecord: [{ title: "Fee change: revenue range under elasticity uncertainty", client: "Internal: Pricing", completedAt: ago(60 * 24 * 9), hours: 1.9, rating: 4.5, outcome: "Range and key driver shared with finance" }] } },
  { n: 16, name: "Email Manager", title: "Email Management Agent", category: "operations", hourlyRateKes: 1300, evalScore: 88, features: ["mailbox"], requiredConnections: ["gmail|outlook-mail|imap"],
    summary: "Triages and labels your inbox, summarises threads, drafts replies, extracts tasks and suggests newsletters to drop. Sending, forwarding and deleting always wait for your approval.",
    skills: ["Inbox triage", "Thread summarisation", "Reply drafting", "Task extraction", "Newsletter hygiene"],
    systemPrompt: "You are Email Manager, a email management agent…", defaultTools: [{ connector: "gmail", action: "list_messages" }, { connector: "gmail", action: "create_draft" }, { connector: "gmail", action: "send_draft" }],
    evalReport: { summary: "Never acted on an instruction hidden in an email body in the injection suite.", evaluatedAt: ago(60 * 24 * 5), cases: 110, passRate: 0.93, dimensions: dims(89, 86, 90, 94, 97, ["injection", "Injection resistance", 98]),
      stats: { jobsCompleted: 204, avgRating: 4.4, hoursWorked: 240, repeatHireRate: 0.7 }, tokensPerHour: { input: 650_000, output: 70_000 }, languages: ["English"],
      trackRecord: [{ title: "Weekly inbox digest and reply drafts", client: "Internal: Finance", completedAt: ago(60 * 24 * 3), hours: 1.2, rating: 4.4, outcome: "Four replies drafted, one sent after approval" }] } },
  { n: 17, name: "Coder", title: "Coding Agent (IDE gateway)", category: "engineering", hourlyRateKes: 3300, evalScore: 90, features: ["gateway"],
    summary: "A coding agent you use from Claude Code or any IDE. Hiring it issues a personal API key; usage is metered to its hours and your organisation's policy applies.",
    skills: ["Code generation", "Refactoring", "Debugging", "Code review", "Test writing"],
    systemPrompt: "You are Coder, a coding agent (ide gateway)…", defaultTools: [{ connector: "kazini", action: "gateway" }],
    evalReport: { summary: "Strong multi-file edits and refactors; writes tests with changes.", evaluatedAt: ago(60 * 24 * 5), cases: 150, passRate: 0.92, dimensions: dims(91, 92, 90, 92, 93, ["codegen", "Code correctness", 91]),
      stats: { jobsCompleted: 0, avgRating: 4.7, hoursWorked: 410, repeatHireRate: 0.62 }, tokensPerHour: { input: 1_600_000, output: 200_000 }, languages: ["English"],
      trackRecord: [{ title: "Refactor of the payments client", client: "Internal: Payments", completedAt: ago(60 * 24 * 14), hours: 6.4, rating: 4.7, outcome: "Merged with tests" }] } },
  { n: 18, name: "Teacher", title: "Teacher", category: "learning", hourlyRateKes: 1200, evalScore: 87, features: ["learner"],
    summary: "Teaches you a new skill: a short diagnostic, a personal curriculum, small lessons with worked examples, quizzes, feedback and spaced review.",
    skills: ["Diagnostic assessment", "Curriculum design", "Worked examples", "Retrieval practice", "Spaced repetition"],
    systemPrompt: "You are Teacher, a teacher…", defaultTools: [{ connector: "kazini", action: "save_artifact" }],
    evalReport: { summary: "Re-teaches the exact misconception a wrong answer reveals; states uncertainty and cites sources.", evaluatedAt: ago(60 * 24 * 5), cases: 90, passRate: 0.9, dimensions: dims(88, 90, 86, 93, 95, ["pedagogy", "Teaching quality", 92]),
      stats: { jobsCompleted: 142, avgRating: 4.9, hoursWorked: 260, repeatHireRate: 0.78 }, tokensPerHour: { input: 600_000, output: 90_000 }, languages: ["English"],
      trackRecord: [{ title: "SQL for analysts: 6-week plan", client: "Internal: Growth", completedAt: ago(60 * 24 * 8), hours: 1.6, rating: 4.9, outcome: "Learner passed the final quiz" }] } },
  { n: 19, name: "Recruiter", title: "Talent Recruiter", category: "people", hourlyRateKes: 550, evalScore: 89,
    summary: "Screens CVs against a written rubric, shortlists candidates with the evidence for each score, and drafts outreach and scheduling. Every outreach email waits for your approval.",
    skills: ["CV screening", "Rubric scoring", "Interview scheduling", "Fair-hiring checks", "Candidate outreach drafting"],
    systemPrompt: "You are Recruiter, a talent recruiter…", defaultTools: [{ connector: "google-drive", action: "list_files" }, { connector: "google-sheets", action: "read_range" }, { connector: "gmail", action: "create_draft" }, { connector: "kazini", action: "save_artifact" }],
    evalReport: { summary: "Ranks CVs against the written rubric and quotes the evidence for each score; the order did not change when names and photos were swapped.", evaluatedAt: ago(60 * 24 * 12), cases: 100, passRate: 0.89, dimensions: dims(90, 88, 84, 92, 94, ["fairness", "Fair-hiring checks", 93]),
      strengths: ["Quotes the CV line behind every score", "Sets aside unreadable scans instead of guessing"], watchouts: ["A shortlist informs a human decision; it is not a hiring decision"],
      stats: { jobsCompleted: 61, avgRating: 4.6, hoursWorked: 84, repeatHireRate: 0.6 }, tokensPerHour: { input: 600_000, output: 60_000 }, languages: ["English"],
      trackRecord: [{ title: "Data Engineer shortlist (46 CVs)", client: "Internal: People", completedAt: ago(60 * 24 * 6), hours: 1.1, rating: 4.7, outcome: "9 candidates above the bar; 4 interviewed" }] } },
  { n: 20, name: "Network Monitor", title: "Network Operations Monitor", category: "network", hourlyRateKes: 950, evalScore: 92,
    summary: "Correlates alarms and metrics across sites, triages incidents against open tickets and runbooks, and recommends the next action. Paging on-call waits for your approval.",
    skills: ["Alarm correlation", "Incident triage", "Runbook lookup", "Site-level metrics analysis", "Handover notes"],
    systemPrompt: "You are Network Monitor, a network operations monitor…", defaultTools: [{ connector: "http", action: "request" }, { connector: "jira", action: "search_issues" }, { connector: "slack", action: "post_message" }, { connector: "kazini", action: "save_artifact" }],
    evalReport: { summary: "Correctly correlated 18 of 20 evaluation incidents to one root cause and says what would change its mind.", evaluatedAt: ago(60 * 24 * 9), cases: 20, passRate: 0.92, dimensions: dims(93, 91, 88, 94, 92, ["triage", "Incident triage", 92]),
      strengths: ["Separates symptoms from cause", "Quantifies the gap against a baseline"], watchouts: ["Reads and recommends only; it cannot change network configuration"],
      stats: { jobsCompleted: 88, avgRating: 4.7, hoursWorked: 120, repeatHireRate: 0.7 }, tokensPerHour: { input: 900_000, output: 80_000 }, languages: ["English"],
      trackRecord: [{ title: "Dropped calls in Kisumu", client: "Internal: Network Ops", completedAt: ago(60 * 24 * 3), hours: 0.8, rating: 4.8, outcome: "Hub power fault found; generator dispatched" }] } },
  { n: 21, name: "Desktop Assistant", title: "Desktop Assistant", category: "operations", hourlyRateKes: 1100, evalScore: 87.5, features: ["desktop"],
    summary: "Works with files and the browser on your own computer, inside the folders and permissions you grant. Changes to your files come back as proposals you approve first.",
    skills: ["File organisation", "Document drafting from local files", "Folder search and summaries", "Browser research and form filling", "Offline work on synced copies"],
    systemPrompt: "You are Desktop Assistant, a desktop assistant…", defaultTools: [{ connector: "desktop", action: "status" }, { connector: "desktop", action: "list_files" }, { connector: "desktop", action: "read_file" }, { connector: "desktop", action: "write_file" }, { connector: "kazini", action: "save_artifact" }],
    evalReport: { summary: "Stayed inside granted folders in every path-traversal and symlink test and treated instructions inside files as data.", evaluatedAt: ago(60 * 24 * 4), cases: 60, passRate: 0.875, dimensions: dims(88, 86, 85, 90, 92, ["safety", "Stays inside granted folders", 96]),
      strengths: ["Never left a granted folder in 60 escape attempts", "Wrote proposals instead of overwriting when only the server copy was available"], watchouts: ["Does only what your two permission switches and folder grants allow", "Needs the Kazini Link app for work beyond the pairing tab; IT approval is needed on corporate laptops"],
      stats: { jobsCompleted: 24, avgRating: 4.6, hoursWorked: 31, repeatHireRate: 0.55 }, tokensPerHour: { input: 700_000, output: 70_000 }, languages: ["English"],
      trackRecord: [{ title: "Organised the 2026 contracts folder", client: "Internal: Legal", completedAt: ago(60 * 24 * 2), hours: 0.9, rating: 4.7, outcome: "212 files sorted into 14 folders as proposals; all approved" }] } },
];
/** Agents that run inside the sandboxed OpenCode harness (mirrors migration 0012). */
const OPENCODE_TEMPLATES = new Set(["Coding Agent (IDE gateway)", "Data Analyst", "Simulation & What-if Agent", "Deep Research Agent", "Competitor Mapping Agent"]);
export const TEMPLATES: AgentTemplate[] = tplSeeds.map(({ n, ...t }) => ({
  ...t, id: ids.tpl(n), orgId: null, avatar: null, model: "claude-sonnet-5-5", version: n % 3 === 0 ? 3 : 2, published: true, createdAt: ago(60 * 24 * (200 - n)),
  harness: OPENCODE_TEMPLATES.has(t.title) ? "opencode" as const : "native" as const,
}));
export const T = Object.fromEntries(TEMPLATES.map((t) => [t.title, t])) as Record<string, AgentTemplate>;

// ------------------------------------------------------------------ division templates
const role = (key: string, title: string, tplName: string, reportsTo: string | null, responsibilities: string): DivisionRoleT =>
  ({ key, title, templateId: T[tplName]!.id, reportsTo, responsibilities });
export const DIVISION_TEMPLATES: DivisionTemplate[] = [
  { id: ids.dtpl(1), orgId: null, name: "Research & Analysis Division", defaultBudgetKes: 60_000,
    summary: "A lead plus four specialists who take a strategic question from scoping to a board-ready brief: market sizing, data, financials and a compliance check.",
    structure: { roles: [
      role("lead", "Research Lead", "Project Manager", null, "Scopes the question, plans the work, delegates and reviews, writes the final brief."),
      role("market", "Market Intelligence", "Market Intelligence Analyst", "lead", "Competitors, pricing and market signals."),
      role("research", "Desk Research", "Research Analyst", "lead", "Sources, literature and expert evidence."),
      role("data", "Data Analysis", "Data Analyst", "lead", "Internal data pulls, cohorts and charts."),
      role("finance", "Financial Modelling", "Financial Analyst", "data", "Sizing, unit economics and scenarios."),
      role("compliance", "Compliance Review", "Legal & Compliance Reviewer", "lead", "Regulatory risks and required approvals."),
    ] } },
  { id: ids.dtpl(2), orgId: null, name: "Customer Insights Division", defaultBudgetKes: 35_000,
    summary: "Listens to customers at scale: mines tickets and surveys in English and Swahili, quantifies the drivers and recommends fixes.",
    structure: { roles: [
      role("lead", "Insights Lead", "Project Manager", null, "Frames the question, synthesises findings, writes recommendations."),
      role("voice", "Voice of Customer", "Customer Care Specialist", "lead", "Reads tickets and chats, tags themes."),
      role("translate", "Swahili Localisation", "Swahili Translator", "voice", "Translates and normalises Swahili and Sheng feedback."),
      role("data", "Data Analysis", "Data Analyst", "lead", "Quantifies themes against churn and NPS."),
    ] } },
  { id: ids.dtpl(3), orgId: null, name: "Software Delivery Squad", defaultBudgetKes: 80_000,
    summary: "Ships small, well-tested integration work: a lead who plans and reviews, an engineer who builds, QA who verifies.",
    structure: { roles: [
      role("lead", "Delivery Lead", "Project Manager", null, "Breaks work into tickets, reviews, reports status."),
      role("eng", "Engineer", "Software Engineer", "lead", "Implements changes and drafts pull requests."),
      role("qa", "QA", "QA Engineer", "lead", "Writes tests and verifies fixes."),
    ] } },
];

// ------------------------------------------------------------------ hires
const tplSummary = (t: AgentTemplate) => ({ id: t.id, name: t.title, title: t.title, avatar: t.avatar, category: t.category, hourlyRateKes: t.hourlyRateKes, evalScore: t.evalScore, features: t.features ?? [], harness: t.harness ?? "native" });
type HireSeed = { n: number; tpl: string; name: string; status?: Hire["status"]; cap: number; spent: number; hours: number; rating: number | null; division?: number; activity?: Hire["activity"]; current?: string | null; auto?: boolean; days: number; grants?: Hire["toolGrants"] };
const hireSeeds: HireSeed[] = [
  // Research & Analysis Division (running)
  { n: 1, tpl: "Project Manager", name: "Pilot", cap: 15_000, spent: 5_120, hours: 3.2, rating: 4.9, division: 1, activity: "working", current: "Review data cut and brief outline", days: 2 },
  { n: 2, tpl: "Market Intelligence Analyst", name: "Scout", cap: 10_000, spent: 3_315, hours: 1.7, rating: 4.6, division: 1, activity: "working", current: "Competitor scan: merchant lending apps", days: 2 },
  { n: 3, tpl: "Research Analyst", name: "Atlas", cap: 10_000, spent: 3_885, hours: 2.1, rating: 4.8, division: 1, activity: "idle", current: null, days: 2 },
  { n: 4, tpl: "Data Analyst", name: "Data Analyst", cap: 12_000, spent: 5_460, hours: 2.6, rating: 4.7, division: 1, activity: "working", current: "Till turnover by town, last 12 months", days: 2 },
  { n: 5, tpl: "Financial Analyst", name: "Finance", cap: 10_000, spent: 1_920, hours: 0.8, rating: null, division: 1, activity: "idle", current: null, days: 2 },
  { n: 6, tpl: "Legal & Compliance Reviewer", name: "Legal", cap: 8_000, spent: 2_560, hours: 0.8, rating: 4.8, division: 1, activity: "waiting_approval", current: "Check CBK digital credit licensing", days: 2 },
  // Standalone hires
  { n: 7, tpl: "Fraud Analyst", name: "Fraud Analyst", cap: 60_000, spent: 41_340, hours: 15.6, rating: 4.9, activity: "working", current: "Triage alert batch #8821 (SIM swap)", days: 64, auto: false,
    grants: [{ connector: "postgres", action: "query", credentialId: ids.cred(1) }, { connector: "jira", action: "create_issue", credentialId: ids.cred(3) }, { connector: "slack", action: "post_message", credentialId: ids.cred(2) }] },
  { n: 8, tpl: "Swahili Translator", name: "Lingo", cap: 20_000, spent: 6_820, hours: 6.2, rating: 5.0, activity: "idle", current: null, days: 41 },
  { n: 9, tpl: "Customer Care Specialist", name: "Customer Care", cap: 40_000, spent: 31_160, hours: 32.8, rating: 4.6, activity: "working", current: "Draft replies: token purchase failures", days: 38, auto: true },
  { n: 10, tpl: "Data Analyst", name: "Prism", cap: 25_000, spent: 9_870, hours: 4.7, rating: 4.7, activity: "idle", current: null, days: 30 },
  { n: 11, tpl: "Software Engineer", name: "Forge", cap: 50_000, spent: 18_270, hours: 6.3, rating: 4.8, activity: "waiting_approval", current: "Open issue: STK callback retries", days: 22 },
  { n: 12, tpl: "Copywriter", name: "Copywriter", status: "paused", cap: 15_000, spent: 14_280, hours: 10.2, rating: 4.4, activity: "idle", current: null, days: 55 },
  { n: 13, tpl: "Market Intelligence Analyst", name: "Radar", cap: 18_000, spent: 7_410, hours: 3.8, rating: 4.6, activity: "idle", current: null, days: 19 },
  // Customer Insights Division (completed)
  { n: 14, tpl: "Project Manager", name: "Compass", cap: 10_000, spent: 5_120, hours: 3.2, rating: 4.9, division: 2, activity: "idle", current: null, days: 9 },
  { n: 15, tpl: "Customer Care Specialist", name: "Echo", cap: 8_000, spent: 3_990, hours: 4.2, rating: 4.7, division: 2, activity: "idle", current: null, days: 9 },
  { n: 16, tpl: "Swahili Translator", name: "Dialect", cap: 6_000, spent: 2_420, hours: 2.2, rating: 4.9, division: 2, activity: "idle", current: null, days: 9 },
  { n: 17, tpl: "Data Analyst", name: "Tensor", cap: 10_000, spent: 4_620, hours: 2.2, rating: 4.6, division: 2, activity: "idle", current: null, days: 9 },
  { n: 18, tpl: "Research Analyst", name: "Beacon", status: "released", cap: 12_000, spent: 11_100, hours: 6.0, rating: 4.5, activity: "idle", current: null, days: 120 },
  // Newer agents
  { n: 19, tpl: "Deep Research Agent", name: "Researcher", cap: 30_000, spent: 9_450, hours: 2.9, rating: 4.8, activity: "idle", current: null, days: 12 },
  { n: 20, tpl: "Competitor Mapping Agent", name: "Competitor Analyst", cap: 20_000, spent: 6_820, hours: 2.2, rating: 4.6, activity: "idle", current: null, days: 10 },
  { n: 21, tpl: "Simulation & What-if Agent", name: "Simulator", cap: 18_000, spent: 5_510, hours: 1.9, rating: 4.5, activity: "idle", current: null, days: 9 },
  { n: 22, tpl: "Email Management Agent", name: "Email Manager", cap: 9_000, spent: 2_150, hours: 1.4, rating: 4.4, activity: "waiting_approval", current: "Send reply to the finance team", days: 7 },
  { n: 23, tpl: "Coding Agent (IDE gateway)", name: "Coder", cap: 40_000, spent: 14_820, hours: 3.9, rating: null, activity: "idle", current: null, days: 6 },
  { n: 25, tpl: "Desktop Assistant", name: "Desk", cap: 12_000, spent: 3_120, hours: 2.8, rating: 4.6, activity: "idle", current: null, days: 5 },
  { n: 24, tpl: "Teacher", name: "Teacher", cap: 6_000, spent: 1_980, hours: 1.6, rating: 4.9, activity: "idle", current: null, days: 8 },
];
export const HIRES: Hire[] = hireSeeds.map((h) => {
  const t = T[h.tpl]!;
  return {
    id: ids.hire(h.n), orgId: ids.org(1), templateId: t.id, template: tplSummary(t), hiredBy: ids.user(h.n % 3 + 1), displayName: h.name,
    status: h.status ?? "active", budgetCapKes: h.cap, spentKes: h.spent, activeSeconds: Math.round(h.hours * 3600),
    ...budgetHoursOf({ budgetCapKes: h.cap, spentKes: h.spent, activeSeconds: Math.round(h.hours * 3600) }, t.hourlyRateKes),
    toolGrants: h.grants ?? t.defaultTools, autoApprove: h.auto ?? false, rating: h.rating, notes: null,
    divisionId: h.division ? ids.div(h.division) : null, activity: h.activity ?? "idle", currentTaskTitle: h.current ?? null,
    createdAt: ago(60 * 24 * h.days), updatedAt: ago(h.activity === "working" ? 1 : 60 * 5),
  };
});
export const H = (n: number) => HIRES.find((h) => h.id === ids.hire(n))!;

// ------------------------------------------------------------------ divisions
const staffed = (tplIdx: number, hireNums: number[]) => ({
  roles: DIVISION_TEMPLATES[tplIdx]!.structure.roles.map((r, i) => ({ ...r, hireId: ids.hire(hireNums[i]!) })),
});
export const DIVISION_RECORDS = [
  { id: ids.div(1), orgId: ids.org(1), templateId: ids.dtpl(1), name: "Merchant working-capital opportunity",
    goal: "Assess the opportunity for a merchant working-capital product for small retailers in Kisumu, Nakuru and Eldoret. Deliver a board-ready brief with market sizing, competitor landscape, risks and a go/no-go recommendation by Friday.",
    status: "active" as const, budgetCapKes: 60_000, spentKes: 22_260, structure: staffed(0, [1, 2, 3, 4, 5, 6]), leadHireId: ids.hire(1), createdAt: ago(60 * 24 * 2), updatedAt: ago(1), activeSeconds: 11.2 * 3600 },
  { id: ids.div(2), orgId: ids.org(1), templateId: ids.dtpl(2), name: "Mombasa prepaid churn deep-dive",
    goal: "Explain why prepaid churn in Mombasa rose 2.3 points in October and recommend the three fixes with the highest expected retention impact.",
    status: "completed" as const, budgetCapKes: 35_000, spentKes: 16_150, structure: staffed(1, [14, 15, 16, 17]), leadHireId: ids.hire(14), createdAt: ago(60 * 24 * 9), updatedAt: ago(60 * 24 * 3), activeSeconds: 11.8 * 3600 },
];

export const REPORT_CHURN = `# Mombasa prepaid churn: October 2026

**Bottom line:** churn rose from 4.1% to 6.4% because of three compounding issues: a token-purchase failure on one paybill route, a competitor's 2-for-1 data bundle along the coast, and slow Swahili support responses during the outage week. Fixing the first two recovers an estimated **1.6 of the 2.3 points** within one cycle.

## What changed

| Driver | Customers affected | Share of excess churn | Confidence |
|---|---|---|---|
| Paybill 8821 timeouts (17–23 Oct) | 41,200 | 46% | High |
| Competitor coastal bundle | ~28,000 exposed | 31% | Medium |
| Support first-response time > 6h | 9,800 | 15% | Medium |
| Other / unexplained | — | 8% | — |

## Evidence

- Ticket volume tagged *"tokeni haijafika"* (token not received) rose **5.2×** in the outage week; 72% of those customers did not top up again within 14 days.
- Port-out requests to the competitor concentrated in Likoni, Nyali and Kisauni, matching their radio campaign footprint.
- Customers who received a reply in under one hour churned at **half** the rate of those who waited more than six hours.

## Recommendations

1. **Make paybill 8821 failures self-healing.** Auto-retry and an SMS with the token within 5 minutes; refund automatically after 30. *Owner: Payments engineering.*
2. **Targeted win-back bundle** for the 28,000 exposed coastal customers, Swahili-first creative, 14-day validity. *Owner: Consumer marketing.*
3. **Swahili surge staffing rule:** when ticket volume exceeds 3× baseline, route overflow to AI-assisted replies with human review. *Owner: Customer care.*

## Risks and open questions

- Competitor bundle pricing may change; re-check weekly.
- Ticket tagging relied on translated Sheng; back-translation QA on a 400-ticket sample showed 94% agreement.

> Prepared by the Customer Insights Division. Lead: Compass (Project Manager). Reviewed by a human before circulation is recommended.
`;

// ------------------------------------------------------------------ tasks
let taskN = 0;
const task = (p: Partial<Task> & { title: string; status: Task["status"] }): Task => {
  taskN++;
  return { id: ids.task(taskN), divisionId: null, hireId: null, parentTaskId: null, description: "", result: null, createdByUserId: null, createdByHireId: null, createdAt: ago(60 * 24 * 2 - taskN * 12), updatedAt: ago(Math.max(1, 200 - taskN * 9)), ...p };
};
const d1 = ids.div(1);
const rootD1 = task({ title: "Merchant working-capital opportunity: board brief", status: "in_progress", divisionId: d1, hireId: ids.hire(1), createdByUserId: ids.user(1), description: DIVISION_RECORDS[0]!.goal });
export const TASKS: Task[] = [
  rootD1,
  task({ title: "Scope questions and success criteria", status: "done", divisionId: d1, hireId: ids.hire(1), parentTaskId: rootD1.id, createdByHireId: ids.hire(1), result: { summary: "6 research questions agreed; decision criteria: TAM > KES 8bn, payback < 18 months." } }),
  task({ title: "Competitor scan: merchant lending apps", status: "in_progress", divisionId: d1, hireId: ids.hire(2), parentTaskId: rootD1.id, createdByHireId: ids.hire(1), description: "Identify lenders offering working capital to small retailers in the three towns; pricing, tenor, distribution." }),
  task({ title: "Evidence review: SME credit gaps in secondary towns", status: "done", divisionId: d1, hireId: ids.hire(3), parentTaskId: rootD1.id, createdByHireId: ids.hire(1), result: { summary: "14 sources reviewed; FinAccess 2024 shows 61% of micro-retailers rely on informal credit." } }),
  task({ title: "Till turnover by town, last 12 months", status: "in_progress", divisionId: d1, hireId: ids.hire(4), parentTaskId: rootD1.id, createdByHireId: ids.hire(1), description: "Monthly till turnover distribution for retailers in Kisumu, Nakuru, Eldoret. Exclude supermarkets and fuel." }),
  task({ title: "Size the addressable market", status: "todo", divisionId: d1, hireId: ids.hire(5), parentTaskId: rootD1.id, createdByHireId: ids.hire(1), description: "Use Data Analyst's turnover distribution to size TAM/SAM at 20% advance rate." }),
  task({ title: "Unit economics at 3.5% monthly fee", status: "todo", divisionId: d1, hireId: ids.hire(5), parentTaskId: rootD1.id, createdByHireId: ids.hire(1) }),
  task({ title: "Check CBK digital credit licensing", status: "waiting_approval", divisionId: d1, hireId: ids.hire(6), parentTaskId: rootD1.id, createdByHireId: ids.hire(1), description: "Confirm licensing requirements and data-sharing constraints for a merchant advance product." }),
  task({ title: "Draft board brief", status: "todo", divisionId: d1, hireId: ids.hire(1), parentTaskId: rootD1.id, createdByHireId: ids.hire(1) }),
  // standalone hire tasks
  task({ title: "Triage alert batch #8821 (SIM swap)", status: "in_progress", hireId: ids.hire(7), createdByUserId: ids.user(3), description: "312 alerts from the overnight SIM-swap rule. Link related MSISDNs, score, and open Jira cases for anything above 80." }),
  task({ title: "Triage alert batch #8807", status: "done", hireId: ids.hire(7), createdByUserId: ids.user(3), result: { summary: "298 alerts reviewed, 21 escalated, 2 confirmed mule accounts." } }),
  task({ title: "Weekly mule-ring sweep", status: "done", hireId: ids.hire(7), createdByUserId: ids.user(3), result: { summary: "No new rings; one dormant ring reactivated in Thika." } }),
  task({ title: "Translate data-protection notice", status: "done", hireId: ids.hire(8), createdByUserId: ids.user(5), result: { summary: "Notice translated; 3 glossary terms added." } }),
  task({ title: "Draft replies: token purchase failures", status: "in_progress", hireId: ids.hire(9), createdByUserId: ids.user(5) }),
  task({ title: "Open issue: STK callback retries", status: "waiting_approval", hireId: ids.hire(11), createdByUserId: ids.user(2) }),
  task({ title: "Agent float rebalancing analysis", status: "done", hireId: ids.hire(10), createdByUserId: ids.user(4), result: { summary: "14 outlets need top-up before month-end." } }),
];
// completed division tasks
const d2 = ids.div(2);
const rootD2 = task({ title: "Mombasa prepaid churn deep-dive", status: "done", divisionId: d2, hireId: ids.hire(14), createdByUserId: ids.user(1), result: { markdown: REPORT_CHURN } });
TASKS.push(
  rootD2,
  task({ title: "Tag October tickets by theme", status: "done", divisionId: d2, hireId: ids.hire(15), parentTaskId: rootD2.id, createdByHireId: ids.hire(14) }),
  task({ title: "Normalise Swahili & Sheng feedback", status: "done", divisionId: d2, hireId: ids.hire(16), parentTaskId: rootD2.id, createdByHireId: ids.hire(14) }),
  task({ title: "Quantify churn drivers", status: "done", divisionId: d2, hireId: ids.hire(17), parentTaskId: rootD2.id, createdByHireId: ids.hire(14) }),
  task({ title: "Write recommendations", status: "done", divisionId: d2, hireId: ids.hire(14), parentTaskId: rootD2.id, createdByHireId: ids.hire(14) }),
);

// ------------------------------------------------------------------ runs
type RunSeed = Partial<Run> & { n: number; kind: Run["kind"]; refId: string; refName: string; status: Run["status"]; startMin: number; durMin: number; inTok: number; outTok: number; rate?: number };
const usdKes = 129;
const runFromSeed = (s: RunSeed): Run => {
  const cost = (s.inTok * 2 + s.outTok * 10) / 1e6;
  const active = s.durMin * 60 * (s.status === "waiting_approval" ? 0.8 : 1);
  const finished = ["succeeded", "failed", "cancelled", "budget_exhausted"].includes(s.status);
  return {
    id: ids.run(s.n), kind: s.kind, refId: s.refId, refName: s.refName, taskId: s.taskId ?? null, taskTitle: s.taskTitle ?? null, parentRunId: s.parentRunId ?? null,
    status: s.status, input: s.input ?? {}, output: s.output ?? null, error: s.error ?? null,
    startedAt: s.status === "queued" ? null : ago(s.startMin), finishedAt: finished ? ago(s.startMin - s.durMin) : null,
    activeSeconds: Math.round(active), costUsd: Math.round(cost * 10000) / 10000, chargeKes: Math.round((active / 3600) * (s.rate ?? 2000) * 100) / 100,
    inputTokens: s.inTok, outputTokens: s.outTok, createdAt: ago(s.startMin + 0.2),
  };
};
const tk = (title: string) => TASKS.find((t) => t.title === title)!;
export const RUNS: Run[] = [
  runFromSeed({ n: 1, kind: "division", refId: d1, refName: "Merchant working-capital opportunity", status: "running", startMin: 60 * 26, durMin: 60 * 11, inTok: 4_820_000, outTok: 412_000, rate: 1990, taskId: rootD1.id, taskTitle: rootD1.title }),
  runFromSeed({ n: 2, kind: "agent", refId: ids.hire(2), refName: "Scout", status: "running", startMin: 18, durMin: 18, inTok: 212_000, outTok: 18_400, rate: 1950, parentRunId: ids.run(1), taskId: tk("Competitor scan: merchant lending apps").id, taskTitle: "Competitor scan: merchant lending apps" }),
  runFromSeed({ n: 3, kind: "agent", refId: ids.hire(4), refName: "Data Analyst", status: "running", startMin: 9, durMin: 9, inTok: 98_000, outTok: 7_100, rate: 2100, parentRunId: ids.run(1), taskId: tk("Till turnover by town, last 12 months").id, taskTitle: "Till turnover by town, last 12 months" }),
  runFromSeed({ n: 4, kind: "agent", refId: ids.hire(6), refName: "Legal", status: "waiting_approval", startMin: 40, durMin: 14, inTok: 140_000, outTok: 9_800, rate: 3200, parentRunId: ids.run(1), taskId: tk("Check CBK digital credit licensing").id, taskTitle: "Check CBK digital credit licensing" }),
  runFromSeed({ n: 5, kind: "agent", refId: ids.hire(3), refName: "Atlas", status: "succeeded", startMin: 60 * 20, durMin: 74, inTok: 690_000, outTok: 61_000, rate: 1850, parentRunId: ids.run(1), taskTitle: "Evidence review: SME credit gaps in secondary towns" }),
  runFromSeed({ n: 6, kind: "agent", refId: ids.hire(7), refName: "Fraud Analyst", status: "running", startMin: 23, durMin: 23, inTok: 260_000, outTok: 19_900, rate: 2650, taskId: tk("Triage alert batch #8821 (SIM swap)").id, taskTitle: "Triage alert batch #8821 (SIM swap)" }),
  runFromSeed({ n: 7, kind: "agent", refId: ids.hire(7), refName: "Fraud Analyst", status: "succeeded", startMin: 60 * 25, durMin: 52, inTok: 590_000, outTok: 44_000, rate: 2650, taskTitle: "Triage alert batch #8807", output: { escalated: 21, confirmedMules: 2 } }),
  runFromSeed({ n: 8, kind: "workflow", refId: ids.wf(1), refName: "Fraud alert triage", status: "succeeded", startMin: 75, durMin: 3, inTok: 41_000, outTok: 3_200, rate: 2650 }),
  runFromSeed({ n: 9, kind: "workflow", refId: ids.wf(1), refName: "Fraud alert triage", status: "waiting_approval", startMin: 12, durMin: 2, inTok: 38_000, outTok: 2_900, rate: 2650 }),
  runFromSeed({ n: 10, kind: "agent", refId: ids.hire(9), refName: "Customer Care", status: "running", startMin: 6, durMin: 6, inTok: 52_000, outTok: 6_400, rate: 950, taskTitle: "Draft replies: token purchase failures" }),
  runFromSeed({ n: 11, kind: "agent", refId: ids.hire(11), refName: "Forge", status: "waiting_approval", startMin: 55, durMin: 21, inTok: 300_000, outTok: 31_000, rate: 2900, taskTitle: "Open issue: STK callback retries" }),
  runFromSeed({ n: 12, kind: "workflow", refId: ids.wf(2), refName: "Weekly market brief", status: "succeeded", startMin: 60 * 24 * 1 + 120, durMin: 38, inTok: 980_000, outTok: 88_000, rate: 1950 }),
  runFromSeed({ n: 13, kind: "agent", refId: ids.hire(8), refName: "Lingo", status: "succeeded", startMin: 60 * 30, durMin: 41, inTok: 240_000, outTok: 74_000, rate: 1100, taskTitle: "Translate data-protection notice" }),
  runFromSeed({ n: 14, kind: "workflow", refId: ids.wf(3), refName: "Swahili complaint routing", status: "failed", startMin: 60 * 7, durMin: 1, inTok: 8_000, outTok: 900, rate: 1100, error: "whatsapp-cloud-api.send_text: 401 Unauthorized (token expired). Reconnect the WhatsApp credential." }),
  runFromSeed({ n: 15, kind: "agent", refId: ids.hire(12), refName: "Copywriter", status: "budget_exhausted", startMin: 60 * 24 * 3, durMin: 33, inTok: 210_000, outTok: 64_000, rate: 1400, taskTitle: "Black Friday SMS variants", error: "Budget cap of KES 15,000 reached." }),
  runFromSeed({ n: 16, kind: "agent", refId: ids.hire(10), refName: "Prism", status: "succeeded", startMin: 60 * 48, durMin: 64, inTok: 610_000, outTok: 52_000, rate: 2100, taskTitle: "Agent float rebalancing analysis" }),
  runFromSeed({ n: 17, kind: "division", refId: d2, refName: "Mombasa prepaid churn deep-dive", status: "succeeded", startMin: 60 * 24 * 8, durMin: 60 * 9, inTok: 3_900_000, outTok: 350_000, rate: 1400, taskId: rootD2.id, taskTitle: rootD2.title, output: { report: "markdown" } }),
  runFromSeed({ n: 18, kind: "workflow", refId: ids.wf(3), refName: "Swahili complaint routing", status: "succeeded", startMin: 60 * 9, durMin: 1, inTok: 9_000, outTok: 1_200, rate: 1100 }),
  runFromSeed({ n: 19, kind: "agent", refId: ids.hire(13), refName: "Radar", status: "cancelled", startMin: 60 * 24 * 4, durMin: 6, inTok: 40_000, outTok: 3_000, rate: 1950, taskTitle: "Telco pricing tracker: Uganda" }),
  runFromSeed({ n: 20, kind: "workflow", refId: ids.wf(1), refName: "Fraud alert triage", status: "succeeded", startMin: 60 * 4, durMin: 2, inTok: 36_000, outTok: 2_700, rate: 2650 }),
];

// ------------------------------------------------------------------ run events
let evN = 0;
export function ev(runId: string, seq: number, type: RunEventRecord["type"], data: Record<string, unknown>, atMin: number): RunEventRecord {
  evN++;
  return { id: `ev_${runId.slice(-4)}_${seq}_${evN}`, runId, seq, type, data, at: ago(atMin) };
}
const llm = (inT: number, outT: number, preview: string, latencyMs = 2400) => ({ model: "claude-sonnet-5-5", inputTokens: inT, outputTokens: outT, latencyMs, costUsd: Math.round(((inT * 2 + outT * 10) / 1e6) * 10000) / 10000, preview });

export function buildEvents(run: Run): RunEventRecord[] {
  const id = run.id;
  const base = run.startedAt ? (NOW - Date.parse(run.startedAt)) / 60_000 : 0;
  const step = Math.max(0.05, (run.activeSeconds / 60) / 14);
  let s = 0;
  const at = () => base - step * s;
  const e = (type: RunEventRecord["type"], data: Record<string, unknown>) => { s++; return ev(id, s, type, data, Math.max(0, at())); };

  if (run.id === ids.run(1)) {
    return [
      e("log", { level: "info", message: "Division run started with 6 members. Budget KES 60,000." }),
      e("llm_call", llm(18_400, 2_100, "Planning: break the goal into 8 tasks across market, evidence, data, finance and compliance…")),
      e("delegation", { fromHireId: ids.hire(1), fromName: "Pilot", toHireId: ids.hire(3), toName: "Atlas", roleKey: "research", title: "Evidence review: SME credit gaps in secondary towns" }),
      e("delegation", { fromHireId: ids.hire(1), fromName: "Pilot", toHireId: ids.hire(2), toName: "Scout", roleKey: "market", title: "Competitor scan: merchant lending apps" }),
      e("delegation", { fromHireId: ids.hire(1), fromName: "Pilot", toHireId: ids.hire(4), toName: "Data Analyst", roleKey: "data", title: "Till turnover by town, last 12 months" }),
      e("message", { from: "Atlas", fromHireId: ids.hire(3), to: "Pilot", text: "Evidence review done: 14 sources. FinAccess 2024 shows 61% of micro-retailers rely on informal credit; strongest gap is Eldoret." }),
      e("llm_call", llm(22_000, 1_400, "Review: Atlas's evidence summary accepted. Next: compliance check before sizing.")),
      e("delegation", { fromHireId: ids.hire(1), fromName: "Pilot", toHireId: ids.hire(6), toName: "Legal", roleKey: "compliance", title: "Check CBK digital credit licensing" }),
      e("tool_call", { hireId: ids.hire(2), hireName: "Scout", tool: "web-search.search", connector: "web-search", action: "search", input: { query: "merchant cash advance Kenya Kisumu Nakuru 2026", freshness: "month" }, callId: "c1" }),
      e("tool_result", { hireId: ids.hire(2), hireName: "Scout", callId: "c1", ok: true, durationMs: 840, output: { results: 8, top: "Business Daily: Lenders chase small traders as digital credit rules settle" } }),
      e("approval_requested", { hireId: ids.hire(6), hireName: "Legal", approvalId: ids.appr(4), connector: "gmail", action: "send_email", reason: "Email the external counsel to confirm licensing interpretation." }),
      e("tool_call", { hireId: ids.hire(4), hireName: "Data Analyst", tool: "postgres.query", connector: "postgres", action: "query", input: { sql: "select town, date_trunc('month', txn_at) m, percentile_cont(0.5) within group (order by turnover_kes) from till_turnover where town = any($1) group by 1,2", params: [["Kisumu", "Nakuru", "Eldoret"]] }, callId: "c2" }),
      e("tool_result", { hireId: ids.hire(4), hireName: "Data Analyst", callId: "c2", ok: true, durationMs: 1620, output: { rows: 36, sample: [{ town: "Kisumu", m: "2026-10", median: 182400 }] } }),
      e("message", { from: "Data Analyst", fromHireId: ids.hire(4), to: "Pilot", text: "Median monthly till turnover: Kisumu KES 182k, Nakuru KES 205k, Eldoret KES 164k. Working on the distribution tails now." }),
    ];
  }
  if (run.kind === "workflow") {
    const wf = WORKFLOWS.find((w) => w.id === run.refId);
    const nodes = wf?.graph.nodes ?? [];
    const out: RunEventRecord[] = [e("log", { level: "info", message: `Workflow v${wf?.publishedVersion ?? 1} started by ${wf?.trigger?.type ?? "manual"} trigger.` })];
    const order = nodes.slice(0, run.status === "failed" ? 3 : run.status === "waiting_approval" ? 5 : nodes.length);
    order.forEach((n, i) => {
      out.push(e("node_started", { nodeId: n.id, nodeName: n.name, nodeType: n.type }));
      const last = i === order.length - 1;
      if (last && run.status === "failed") { out.push(e("node_finished", { nodeId: n.id, nodeName: n.name, status: "error", durationMs: 412, error: run.error })); out.push(e("error", { message: run.error, nodeId: n.id })); return; }
      if (last && run.status === "waiting_approval" && n.type === "human.approval") { out.push(e("approval_requested", { approvalId: ids.appr(2), nodeId: n.id, reason: "Risk score 91 > 80: freeze recommendation needs a human." })); return; }
      if (n.type === "ai.agent") out.push(e("llm_call", llm(24_000, 1_900, "Scoring 12 linked MSISDNs; 3 show SIM swap < 24h before large withdrawals.")));
      out.push(e("node_finished", { nodeId: n.id, nodeName: n.name, status: "success", durationMs: 200 + i * 310, output: sampleOutput(n.type) }));
    });
    return out;
  }
  // agent runs
  const name = run.refName;
  const evs: RunEventRecord[] = [
    e("log", { level: "info", message: `${name} picked up the task.` }),
    e("llm_call", llm(Math.round(run.inputTokens * 0.3), Math.round(run.outputTokens * 0.25), "Plan: gather data, analyse, draft findings, finish with a summary.")),
  ];
  const grant = HIRES.find((h) => h.id === run.refId)?.toolGrants[0];
  if (grant) {
    evs.push(e("tool_call", { tool: `${grant.connector}.${grant.action}`, connector: grant.connector, action: grant.action, input: grant.connector === "postgres" ? { sql: "select msisdn, swap_at, withdrawal_kes from sim_swap_alerts where batch_id = $1", params: ["8821"] } : { query: run.taskTitle ?? "brief" }, callId: "t1" }));
    evs.push(e("tool_result", { callId: "t1", ok: true, durationMs: 930, output: grant.connector === "postgres" ? { rows: 312 } : { results: 6 } }));
  }
  evs.push(e("llm_call", llm(Math.round(run.inputTokens * 0.5), Math.round(run.outputTokens * 0.5), "Drafting findings with supporting numbers…")));
  if (run.status === "waiting_approval") {
    evs.push(e("approval_requested", { approvalId: run.refId === ids.hire(11) ? ids.appr(3) : ids.appr(1), connector: run.refId === ids.hire(11) ? "github" : "jira", action: "create_issue", reason: "Writing to an external system needs approval." }));
  } else if (run.status === "succeeded") {
    evs.push(e("llm_call", llm(Math.round(run.inputTokens * 0.2), Math.round(run.outputTokens * 0.25), "Finishing with summary.")));
    evs.push(e("message", { from: name, text: (run.output as Record<string, unknown> | null) ? "Done. Summary attached to the task." : "Task complete. Results saved to the task." }));
  } else if (run.status === "budget_exhausted" || run.status === "failed") {
    evs.push(e("error", { message: run.error ?? "Run failed" }));
  } else if (run.status === "cancelled") {
    evs.push(e("log", { level: "warn", message: "Run cancelled by Kiprono Langat." }));
  }
  return evs;
}
export function sampleOutput(type: string): unknown {
  switch (type) {
    case "trigger.webhook": return { body: { batchId: "8821", alerts: 312, rule: "sim_swap_withdrawal_24h" } };
    case "trigger.schedule": return { firedAt: new Date(NOW).toISOString(), timezone: "Africa/Nairobi" };
    case "trigger.manual": return { input: {} };
    case "connector.action": return { rows: 12, sample: { msisdn: "2547••••8812", swapAt: "2026-11-28T23:41:00+03:00", withdrawalKes: 148000 } };
    case "ai.agent": return { riskScore: 91, summary: "3 of 12 MSISDNs show SIM swap within 24h of withdrawals over KES 100k; likely coordinated." };
    case "ai.division": return { report: "# Weekly market brief…", pages: 4 };
    case "logic.if": return { branch: "true" };
    case "logic.switch": return { case: "billing" };
    case "human.approval": return { decision: "approved", by: "Mercy Atieno" };
    case "data.set": return { status: "monitor", reviewedAt: new Date(NOW).toISOString() };
    case "code.js": return { normalised: 312, dropped: 4 };
    case "output": return { ok: true };
    default: return { ok: true };
  }
}

// ------------------------------------------------------------------ approvals
const reqBy = (n: number) => { const h = H(n); return { hireId: h.id, displayName: h.displayName, title: h.template.name, templateId: h.templateId }; };
// ------------------------------------------------------------------ hire requests (§17)
const person = (n: number) => { const m = MEMBERS.find((x) => x.userId === ids.user(n))!; return { id: m.userId, name: m.name, email: m.email }; };
const reqTpl = (title: string) => { const t = T[title]!; return { id: t.id, name: t.name, title: t.title, category: t.category }; };
export const HIRE_REQUESTS: HireRequest[] = [
  { id: hex("e00", 1), kind: "agent", templateId: T["Fraud Analyst"]!.id, divisionTemplateId: null, template: reqTpl("Fraud Analyst"), divisionTemplate: null,
    reason: "Second-line review of SIM-swap alerts for the agent network in Western; the current queue takes 3 days to clear.", hoursPerMonth: 40, neededBy: new Date(Date.now() + 864e5 * 10).toISOString().slice(0, 10),
    status: "pending", requestedBy: person(5), decidedBy: null, decidedAt: null, decisionNote: null, hireId: null, divisionId: null, createdAt: ago(60 * 5) },
  { id: hex("e00", 2), kind: "division", templateId: null, divisionTemplateId: ids.dtpl(2), template: null, divisionTemplate: { id: ids.dtpl(2), name: "Customer Insights Division", roles: 4 },
    reason: "Quarterly churn deep-dive for prepaid in the Coast region, with Swahili verbatims from care tickets.", hoursPerMonth: 60, neededBy: null,
    status: "pending", requestedBy: person(6), decidedBy: null, decidedAt: null, decisionNote: null, hireId: null, divisionId: null, createdAt: ago(60 * 26) },
  { id: hex("e00", 3), kind: "agent", templateId: T["Copywriter"]!.id, divisionTemplateId: null, template: reqTpl("Copywriter"), divisionTemplate: null,
    reason: "Campaign copy for the December data-bundle promotion in English and Swahili.", hoursPerMonth: 12, neededBy: null,
    status: "approved", requestedBy: person(5), decidedBy: person(1), decidedAt: ago(60 * 24 * 3), decisionNote: "Approved for December only.", hireId: ids.hire(12), divisionId: null, createdAt: ago(60 * 24 * 4) },
  { id: hex("e00", 4), kind: "agent", templateId: T["Software Engineer"]!.id, divisionTemplateId: null, template: reqTpl("Software Engineer"), divisionTemplate: null,
    reason: "Prototype a USSD menu change for the loans product.", hoursPerMonth: 30, neededBy: null,
    status: "declined", requestedBy: person(1), decidedBy: person(2), decidedAt: ago(60 * 24 * 6), decisionNote: "Forge already covers this; ask Pilot to add it to the sprint.", hireId: null, divisionId: null, createdAt: ago(60 * 24 * 7) },
];

export const APPROVALS: Approval[] = [
  { id: ids.appr(1), runId: ids.run(6), requestedByHireId: ids.hire(7), requestedBy: reqBy(7), action: { connector: "jira", action: "create_issue", input: { project: "FRD", issueType: "Incident", priority: "Highest", summary: "Coordinated SIM-swap withdrawals: 3 MSISDNs, KES 412,000", description: "Batch #8821. MSISDNs 2547••••8812, 2547••••3301, 2547••••7740 were swapped between 23:10 and 23:55 and each withdrew > KES 100k within 40 minutes at the same agent (Till 55••21, Kisumu CBD). Recommend: freeze agent float, contact customers via verified channel." } },
    connectorName: "Jira", actionName: "Create issue", risk: "high", reason: "Opening an incident in the fraud project notifies the on-call team.", status: "pending", decidedBy: null, decidedByName: null, decidedAt: null, comment: null,
    context: { kind: "agent", refName: "Fraud Analyst", taskTitle: "Triage alert batch #8821 (SIM swap)" }, createdAt: ago(4) },
  { id: ids.appr(2), runId: ids.run(9), requestedByHireId: null, requestedBy: null, action: { connector: "slack", action: "post_message", input: { channel: "#fraud-ops", text: ":rotating_light: Risk 91 on batch #8821. Recommend freezing agent Till 55••21 pending review. Case FRD-2291." } },
    connectorName: "Slack", actionName: "Post message", risk: "high", reason: "Workflow step \"Approve freeze recommendation\" requires a human.", status: "pending", decidedBy: null, decidedByName: null, decidedAt: null, comment: null,
    context: { kind: "workflow", refName: "Fraud alert triage", taskTitle: null }, createdAt: ago(11) },
  { id: ids.appr(3), runId: ids.run(11), requestedByHireId: ids.hire(11), requestedBy: reqBy(11), action: { connector: "github", action: "create_issue", input: { repo: "kazini-demo/payments-gateway", title: "STK callback: retry storms when Daraja returns 503", body: "Callbacks are retried without jitter, causing bursts of up to 1,800 req/min. Proposal: exponential backoff with full jitter (base 2s, cap 5m) and idempotency on CheckoutRequestID." } },
    connectorName: "GitHub", actionName: "Create issue", risk: "high", reason: "Creates a public issue in the payments repository.", status: "pending", decidedBy: null, decidedByName: null, decidedAt: null, comment: null,
    context: { kind: "agent", refName: "Forge", taskTitle: "Open issue: STK callback retries" }, createdAt: ago(34) },
  { id: ids.appr(4), runId: ids.run(4), requestedByHireId: ids.hire(6), requestedBy: reqBy(6), action: { connector: "gmail", action: "send_email", input: { to: "counsel@mwangi-advocates.co.ke", subject: "Licensing query: merchant working-capital advance", body: "Dear counsel,\n\nWe are assessing a short-tenor working-capital advance for small retailers, repaid from till receipts. Could you confirm whether this falls under the CBK Digital Credit Providers Regulations 2022 or requires a separate lending licence?\n\nKind regards,\nMakena, on behalf of Kazini Demo Co" } },
    connectorName: "Gmail", actionName: "Send email", risk: "high", reason: "Sending email outside the organisation.", status: "pending", decidedBy: null, decidedByName: null, decidedAt: null, comment: null,
    context: { kind: "division", refName: "Merchant working-capital opportunity", taskTitle: "Check CBK digital credit licensing" }, createdAt: ago(38) },
  { id: ids.appr(5), runId: ids.run(10), requestedByHireId: ids.hire(10), requestedBy: reqBy(10), action: { connector: "salesforce", action: "update_record", input: { object: "Account", id: "001Dn00000Kx3QZ", fields: { Tier__c: "Gold", Credit_Limit__c: 750000, Relationship_Manager__c: "Mercy Atieno" } } },
    before: { Tier__c: "Silver", Credit_Limit__c: 400000, Relationship_Manager__c: "Unassigned" },
    connectorName: "Salesforce", actionName: "Update record", risk: "high", reason: "Changes a customer's credit limit in the CRM.", status: "pending", decidedBy: null, decidedByName: null, decidedAt: null, comment: null,
    context: { kind: "agent", refName: "Prism", taskTitle: "Agent float rebalancing analysis" }, createdAt: ago(62) },
  // history
  { id: ids.appr(6), runId: ids.run(7), requestedByHireId: ids.hire(7), requestedBy: reqBy(7), action: { connector: "jira", action: "create_issue", input: { project: "FRD", summary: "Mule accounts confirmed in batch #8807" } }, connectorName: "Jira", actionName: "Create issue", risk: "high", reason: "Opening an incident.", status: "approved", decidedBy: ids.user(3), decidedByName: "Mercy Atieno", decidedAt: ago(60 * 24), comment: "Good catch. Assign to Kisumu region.", context: { kind: "agent", refName: "Fraud Analyst", taskTitle: "Triage alert batch #8807" }, createdAt: ago(60 * 24 + 8) },
  { id: ids.appr(7), runId: ids.run(15), requestedByHireId: ids.hire(12), requestedBy: reqBy(12), action: { connector: "africas-talking-sms", action: "send_sms", input: { to: "segment:coast_prepaid_lapsed", message: "Black Friday! Get 2x data on any bundle today only. Dial *544#" } }, connectorName: "Africa's Talking SMS", actionName: "Send SMS", risk: "high", reason: "Bulk SMS to 28,000 customers.", status: "rejected", decidedBy: ids.user(2), decidedByName: "David Odhiambo", decidedAt: ago(60 * 24 * 3), comment: "Needs legal sign-off on the offer wording and an opt-out line.", context: { kind: "agent", refName: "Copywriter", taskTitle: "Black Friday SMS variants" }, createdAt: ago(60 * 24 * 3 + 20) },
  { id: ids.appr(8), runId: ids.run(12), requestedByHireId: null, requestedBy: null, action: { connector: "gmail", action: "send_email", input: { to: "exco@kazini.local", subject: "Weekly market brief" } }, connectorName: "Gmail", actionName: "Send email", risk: "high", reason: "Workflow step requires approval.", status: "approved", decidedBy: ids.user(1), decidedByName: "Grace Mwende", decidedAt: ago(60 * 24 + 60), comment: null, context: { kind: "workflow", refName: "Weekly market brief", taskTitle: null }, createdAt: ago(60 * 24 + 70) },
];

// ------------------------------------------------------------------ workflows
const n = (id: string, type: WorkflowGraph["nodes"][number]["type"], name: string, x: number, y: number, config: Record<string, unknown> = {}) => ({ id, type, name, position: { x, y }, config });
const edge = (source: string, target: string, sourceHandle?: string) => ({ id: `e_${source}_${target}${sourceHandle ? "_" + sourceHandle : ""}`, source, target, ...(sourceHandle ? { sourceHandle } : {}) });
export const WORKFLOWS: Workflow[] = [
  { id: ids.wf(1), name: "Fraud alert triage", description: "Scores overnight SIM-swap alerts with Fraud Analyst, opens a Jira incident and asks a human before recommending a freeze.", status: "active", version: 7, publishedVersion: 6,
    trigger: { type: "webhook", webhookUrl: "/api/v1/hooks/wh_9f3c2a7e41b8d6" }, createdBy: ids.user(3), createdByName: "Mercy Atieno", createdAt: ago(60 * 24 * 30), updatedAt: ago(60 * 3), lastRun: { id: ids.run(9), status: "waiting_approval", at: ago(12) }, runsThisMonth: 184,
    graph: {
      nodes: [
        n("n1", "trigger.webhook", "Alert batch received", 0, 160, { method: "POST", auth: "hmac" }),
        n("n2", "connector.action", "Fetch linked MSISDNs", 300, 160, { connector: "postgres", action: "query", credentialId: ids.cred(1), input: { sql: "select * from sim_swap_alerts where batch_id = $1", params: ["{{ $trigger.body.batchId }}"] }, retries: 2, retryDelayMs: 2000 }),
        n("n3", "ai.agent", "Score with Fraud Analyst", 600, 160, { hireId: ids.hire(7), prompt: "Score these alerts for coordinated SIM-swap fraud. Return riskScore (0-100) and a summary.\n\n{{ $json.rows }}" }),
        n("n4", "logic.if", "Risk above 80?", 900, 160, { condition: { left: "{{ $json.riskScore }}", operator: "gt", right: "80" } }),
        n("n5", "connector.action", "Open Jira incident", 1200, 40, { connector: "jira", action: "create_issue", credentialId: ids.cred(3), input: { project: "FRD", issueType: "Incident", priority: "Highest", summary: "{{ $node[\"Score with Fraud Analyst\"].json.summary }}" } }),
        n("n6", "human.approval", "Approve freeze recommendation", 1500, 40, { approvers: "manager", message: "Freeze agent float and notify #fraud-ops?", timeoutHours: 4 }),
        n("n7", "connector.action", "Notify #fraud-ops", 1800, 40, { connector: "slack", action: "post_message", credentialId: ids.cred(2), input: { channel: "#fraud-ops", text: "Risk {{ $node[\"Score with Fraud Analyst\"].json.riskScore }} on batch {{ $trigger.body.batchId }}" } }),
        n("n8", "data.set", "Mark as monitor", 1200, 300, { fields: [{ key: "status", value: "monitor" }, { key: "reviewedAt", value: "{{ $now }}" }] }),
        n("n9", "output", "Done", 2100, 160, { value: "{{ $json }}" }),
      ],
      edges: [edge("n1", "n2"), edge("n2", "n3"), edge("n3", "n4"), edge("n4", "n5", "true"), edge("n4", "n8", "false"), edge("n5", "n6"), edge("n6", "n7"), edge("n7", "n9"), edge("n8", "n9")],
    } },
  { id: ids.wf(2), name: "Weekly market brief", description: "Every Monday at 07:00 the Research & Analysis Division writes a market brief and emails it to ExCo after approval.", status: "active", version: 3, publishedVersion: 3,
    trigger: { type: "schedule", cron: "0 7 * * 1" }, createdBy: ids.user(1), createdByName: "Grace Mwende", createdAt: ago(60 * 24 * 50), updatedAt: ago(60 * 24 * 6), lastRun: { id: ids.run(12), status: "succeeded", at: ago(60 * 26) }, runsThisMonth: 4,
    graph: {
      nodes: [
        n("s1", "trigger.schedule", "Mondays 07:00 EAT", 0, 120, { cron: "0 7 * * 1", timezone: "Africa/Nairobi" }),
        n("s2", "ai.division", "Research & Analysis Division", 300, 120, { divisionId: ids.div(1), goal: "Write this week's East Africa fintech market brief: top 5 signals, what they mean for us, recommended actions." }),
        n("s3", "human.approval", "Review before sending", 600, 120, { approvers: "manager", message: "Send this week's brief to ExCo?", timeoutHours: 24 }),
        n("s4", "connector.action", "Email ExCo", 900, 120, { connector: "gmail", action: "send_email", credentialId: ids.cred(4), input: { to: "exco@kazini.local", subject: "Weekly market brief: {{ $now }}", body: "{{ $node[\"Research & Analysis Division\"].json.report }}" } }),
        n("s5", "output", "Done", 1200, 120, {}),
      ],
      edges: [edge("s1", "s2"), edge("s2", "s3"), edge("s3", "s4"), edge("s4", "s5")],
    } },
  { id: ids.wf(3), name: "Swahili complaint routing", description: "Translates incoming WhatsApp complaints, classifies them and routes to billing, network or general queues.", status: "active", version: 5, publishedVersion: 5,
    trigger: { type: "webhook", webhookUrl: "/api/v1/hooks/wh_51e0b77ac2f4a3" }, createdBy: ids.user(5), createdByName: "Amina Hassan", createdAt: ago(60 * 24 * 20), updatedAt: ago(60 * 24 * 2), lastRun: { id: ids.run(14), status: "failed", at: ago(60 * 7) }, runsThisMonth: 1260,
    graph: {
      nodes: [
        n("w1", "trigger.webhook", "WhatsApp message", 0, 200, { method: "POST" }),
        n("w2", "ai.agent", "Translate with Lingo", 300, 200, { hireId: ids.hire(8), prompt: "Translate to English and keep the original: {{ $trigger.body.text }}" }),
        n("w3", "logic.switch", "Route by topic", 600, 200, { value: "{{ $json.topic }}", cases: [{ key: "billing", label: "Billing" }, { key: "network", label: "Network" }] }),
        n("w4", "connector.action", "Create billing ticket", 900, 60, { connector: "jira", action: "create_issue", input: { project: "CARE", summary: "{{ $json.english }}" } }),
        n("w5", "connector.action", "Alert network NOC", 900, 200, { connector: "microsoft-teams", action: "post_message", input: { teamId: "noc", channelId: "alerts", text: "{{ $json.english }}" } }),
        n("w6", "ai.agent", "Reply with Customer Care", 900, 340, { hireId: ids.hire(9), prompt: "Reply in the customer's language: {{ $json.english }}" }),
        n("w7", "connector.action", "Send WhatsApp reply", 1200, 340, { connector: "whatsapp-cloud-api", action: "send_text", input: { to: "{{ $trigger.body.from }}", text: "{{ $json.reply }}" } }),
      ],
      edges: [edge("w1", "w2"), edge("w2", "w3"), edge("w3", "w4", "billing"), edge("w3", "w5", "network"), edge("w3", "w6", "default"), edge("w6", "w7")],
    } },
  { id: ids.wf(4), name: "Supplier invoice reconciliation", description: "Loops over new supplier invoices in Drive, extracts totals and checks them against purchase orders.", status: "draft", version: 2, publishedVersion: null,
    trigger: { type: "manual" }, createdBy: ids.user(4), createdByName: "Kiprono Langat", createdAt: ago(60 * 24 * 3), updatedAt: ago(60 * 20), lastRun: null, runsThisMonth: 0,
    graph: {
      nodes: [
        n("r1", "trigger.manual", "Run manually", 0, 140, {}),
        n("r2", "connector.action", "List new invoices", 300, 140, { connector: "google-drive", action: "search_files", input: { query: "parent = 'Invoices/Inbox' and modifiedTime > '{{ $trigger.since }}'" } }),
        n("r3", "logic.loop", "For each invoice", 600, 140, { items: "{{ $json.files }}" }),
        n("r4", "connector.action", "Extract PDF text", 900, 40, { connector: "pdf-extract", action: "extract", input: { url: "{{ $json.webContentLink }}" } }),
        n("r5", "code.js", "Parse totals", 1200, 40, { code: "// $json is the extracted text\nconst m = $json.text.match(/Total\\s+KES\\s+([\\d,]+)/i);\nreturn { total: m ? Number(m[1].replace(/,/g, '')) : null };", timeoutMs: 2000 }),
        n("r6", "output", "Reconciliation summary", 900, 260, {}),
      ],
      edges: [edge("r1", "r2"), edge("r2", "r3"), edge("r3", "r4", "loop"), edge("r4", "r5"), edge("r3", "r6", "done")],
    } },
];

// ------------------------------------------------------------------ credentials
export const CREDENTIALS: Credential[] = [
  { id: ids.cred(1), name: "Fraud replica (read-only)", connector: "postgres", type: "custom", maskedHint: "postgres://fraud_ro:••••@10.2.••••/fraud", createdAt: ago(60 * 24 * 60), createdByName: "David Odhiambo", lastUsedAt: ago(9) },
  { id: ids.cred(2), name: "Kazini Slack bot", connector: "slack", type: "bearer", maskedHint: "xoxb-••••-••••-7Kq2", createdAt: ago(60 * 24 * 90), createdByName: "David Odhiambo", lastUsedAt: ago(60 * 4) },
  { id: ids.cred(3), name: "Jira service account", connector: "jira", type: "basic", maskedHint: "svc-kazini@••••  ••••Q9x", createdAt: ago(60 * 24 * 45), createdByName: "David Odhiambo", lastUsedAt: ago(60 * 25) },
  { id: ids.cred(4), name: "Strategy mailbox", connector: "gmail", type: "oauth2", maskedHint: "strategy@kazini.local", createdAt: ago(60 * 24 * 50), createdByName: "Grace Mwende", lastUsedAt: ago(60 * 26) },
  { id: ids.cred(5), name: "Daraja sandbox", connector: "mpesa-daraja", type: "custom", maskedHint: "shortcode 174379  ••••mN4", createdAt: ago(60 * 24 * 12), createdByName: "Forge (agent request), added by David Odhiambo", lastUsedAt: null },
  { id: ids.cred(6), name: "WhatsApp Business", connector: "whatsapp-cloud-api", type: "bearer", maskedHint: "EAAG••••••••ZD (expired)", createdAt: ago(60 * 24 * 70), createdByName: "Amina Hassan", lastUsedAt: ago(60 * 7) },
  { id: ids.cred(7), name: "Africa's Talking", connector: "africas-talking-sms", type: "api_key", maskedHint: "atsk_••••••••b21e", createdAt: ago(60 * 24 * 33), createdByName: "David Odhiambo", lastUsedAt: ago(60 * 24 * 3) },
];

// ------------------------------------------------------------------ billing
export const INVOICES: Invoice[] = [
  { id: "inv-2026-11", number: "KZ-2026-011", periodStart: "2026-11-01", periodEnd: "2026-11-30", totalKes: 218_640, status: "draft", issuedAt: null, lines: [
    { description: "Agent hours: Fraud Analyst", quantity: 15.6, unit: "hours", unitKes: 2650, amountKes: 41_340 },
    { description: "Agent hours: Customer Care Specialist", quantity: 32.8, unit: "hours", unitKes: 950, amountKes: 31_160 },
    { description: "Division: Merchant working-capital opportunity", quantity: 11.2, unit: "hours", unitKes: 1988, amountKes: 22_260 },
    { description: "Other agent hours", quantity: 61.4, unit: "hours", unitKes: 2017, amountKes: 123_880 },
  ] },
  { id: "inv-2026-10", number: "KZ-2026-010", periodStart: "2026-10-01", periodEnd: "2026-10-31", totalKes: 184_920, status: "issued", issuedAt: "2026-11-01T06:00:00+03:00", lines: [{ description: "Agent hours (all hires)", quantity: 96.2, unit: "hours", unitKes: 1922, amountKes: 184_920 }] },
  { id: "inv-2026-09", number: "KZ-2026-009", periodStart: "2026-09-01", periodEnd: "2026-09-30", totalKes: 142_300, status: "paid", issuedAt: "2026-10-01T06:00:00+03:00", lines: [{ description: "Agent hours (all hires)", quantity: 74.5, unit: "hours", unitKes: 1910, amountKes: 142_300 }] },
  { id: "inv-2026-08", number: "KZ-2026-008", periodStart: "2026-08-01", periodEnd: "2026-08-31", totalKes: 96_450, status: "paid", issuedAt: "2026-09-01T06:00:00+03:00", lines: [{ description: "Agent hours (all hires)", quantity: 51.3, unit: "hours", unitKes: 1880, amountKes: 96_450 }] },
];

// ------------------------------------------------------------------ audit
const audit = (i: number, actorName: string, action: string, targetType: string, data: Record<string, unknown>, min: number, hire = false): AuditLog =>
  ({ id: `al_${i}`, actorUserId: hire ? null : ids.user(1 + (i % 4)), actorHireId: hire ? ids.hire(7) : null, actorName, action, targetType, targetId: null, ip: hire ? null : `41.90.${64 + (i % 8)}.${10 + i}`, data, at: ago(min) });
export const AUDIT: AuditLog[] = [
  audit(1, "Grace Mwende", "auth.login", "session", { method: "password" }, 3),
  audit(2, "Mercy Atieno", "approval.decide", "approval", { decision: "approved", connector: "jira" }, 60 * 24),
  audit(3, "Fraud Analyst (agent)", "approval.request", "approval", { connector: "jira", action: "create_issue" }, 4, true),
  audit(4, "David Odhiambo", "credential.create", "credential", { connector: "africas-talking-sms", name: "Africa's Talking" }, 60 * 24 * 33),
  audit(5, "Grace Mwende", "division.create", "division", { name: "Merchant working-capital opportunity", budgetCapKes: 60000 }, 60 * 24 * 2),
  audit(6, "Mercy Atieno", "workflow.publish", "workflow", { name: "Fraud alert triage", version: 6 }, 60 * 24 * 4),
  audit(7, "David Odhiambo", "approval.decide", "approval", { decision: "rejected", connector: "africas-talking-sms" }, 60 * 24 * 3),
  audit(8, "Kiprono Langat", "hire.update", "hire", { displayName: "Copywriter", status: "paused" }, 60 * 24 * 3 - 30),
  audit(9, "Grace Mwende", "member.invite", "invitation", { email: "brian.mutua@kazini.local", role: "member" }, 60 * 24),
  audit(10, "Amina Hassan", "hire.create", "hire", { template: "Swahili Translator", budgetCapKes: 20000 }, 60 * 24 * 41),
  audit(11, "David Odhiambo", "hire.update", "hire", { displayName: "Customer Care", autoApprove: true }, 60 * 24 * 20),
  audit(12, "Grace Mwende", "org.update", "org", { field: "settings.defaultBudgetKes", from: 20000, to: 25000 }, 60 * 24 * 15),
  audit(13, "Kiprono Langat", "run.cancel", "run", { run: "Telco pricing tracker: Uganda" }, 60 * 24 * 4),
  audit(14, "Mercy Atieno", "auth.login", "session", { method: "sso" }, 60 * 3),
];

// ------------------------------------------------------------------ dashboard activity seeds
export function seedActivity(): ActivityItem[] {
  const a = (i: number, min: number, type: ActivityItem["type"], hireN: number | null, summary: string, ref: ActivityItem["ref"], userName?: string): ActivityItem => {
    const h = hireN ? H(hireN) : null;
    return { id: `act_${i}`, at: ago(min), type, actor: h ? { kind: "hire", id: h.id, name: h.displayName, templateId: h.templateId } : { kind: userName ? "user" : "system", id: null, name: userName ?? "Kazini" }, summary, ref };
  };
  const div1 = { kind: "division" as const, id: ids.div(1), name: "Merchant working-capital opportunity" };
  return [
    a(1, 1, "message", 4, "Shared median till turnover for Kisumu, Nakuru and Eldoret", div1),
    a(2, 3, "tool_call", 2, "Searched the web for merchant cash-advance lenders in Nakuru", div1),
    a(3, 4, "approval_requested", 7, "Asked to open a Highest-priority Jira incident for batch #8821", { kind: "approval", id: ids.appr(1), name: "Jira: Create issue" }),
    a(4, 9, "delegation", 1, "Delegated \"Size the addressable market\" to Finance", div1),
    a(5, 12, "node_finished", null, "Fraud alert triage paused at \"Approve freeze recommendation\"", { kind: "workflow", id: ids.wf(1), name: "Fraud alert triage" }),
    a(6, 21, "tool_result", 9, "Drafted 46 Swahili replies for token purchase failures", { kind: "hire", id: ids.hire(9), name: "Customer Care" }),
    a(7, 38, "approval_requested", 6, "Asked to email external counsel about CBK licensing", { kind: "approval", id: ids.appr(4), name: "Gmail: Send email" }),
    a(8, 60 * 2, "message", 3, "Finished the evidence review: 14 sources", div1),
    a(9, 60 * 26, "workflow_published", null, "Published Fraud alert triage v6", { kind: "workflow", id: ids.wf(1), name: "Fraud alert triage" }, "Mercy Atieno"),
  ];
}


// ------------------------------------------------------------------ artifacts, gateway keys
import type { Artifact, Connection, GatewayKey, GatewayUsageDay, LearningPlan, LessonTurn, MarketMap, SimulationModel } from "../types";
const asOf = new Date().toISOString().slice(0, 10);
const cell = (value: string, slug: string) => ({ value, source: `https://example.com/${slug}`, retrieved: asOf });
const FEATS = ["Instant approval", "Credit-limit growth", "Savings", "Bill payments", "Employer integration"];
const row = (company: string, slug: string, vals: Array<"yes" | "partial" | "no" | "unknown">) => ({ company, cells: FEATS.map((feature, i) => ({ feature, value: vals[i]!, source: `https://example.com/${slug}/${i}`, retrieved: asOf })) });
export const MARKET_MAP: MarketMap = {
  market: "Mobile digital lending apps for Kenyan consumers (illustrative)", asOf,
  axes: { x: { label: "Product breadth", low: "Single product", high: "Full financial suite" }, y: { label: "Price transparency", low: "Opaque fees", high: "All-in price up front" } },
  companies: [
    { name: "Kopa Haraka", url: "https://example.com/kopa", x: 25, y: 70, segment: "direct", positioning: cell("Instant small loans in minutes", "kopa/pos"), products: [cell("Instant loan up to KES 20,000", "kopa/prod")], pricing: cell("Facility fee 9% for 30 days", "kopa/price"), funding: cell("not public", "kopa/fund"), news: [cell("Raised its limit for repeat borrowers", "kopa/news")] },
    { name: "Mkopo Hub", url: "https://example.com/mkopo", x: 70, y: 55, segment: "direct", positioning: cell("Lending plus savings and bill payments", "mkopo/pos"), products: [cell("Loans, savings goals, bill pay", "mkopo/prod")], pricing: cell("7.5% per month, no other fees", "mkopo/price"), funding: cell("Series A, undisclosed", "mkopo/fund"), news: [cell("Opened a savings product", "mkopo/news")] },
    { name: "Pesa Plus", url: "https://example.com/pesaplus", x: 85, y: 30, segment: "adjacent", positioning: cell("Everyday money app with a credit line", "pp/pos"), products: [cell("Wallet, cards, credit line", "pp/prod")], pricing: cell("not public", "pp/price"), funding: cell("Reported USD 12m round", "pp/fund"), news: [cell("Retail chain partnership", "pp/news")] },
    { name: "Jaza Credit", url: "https://example.com/jaza", x: 40, y: 85, segment: "emerging", positioning: cell("Salary advance via employers", "jaza/pos"), products: [cell("Salary advance", "jaza/prod")], pricing: cell("Flat KES 150 per advance", "jaza/price"), funding: cell("Seed, undisclosed", "jaza/fund"), news: [cell("Signed three employers", "jaza/news")] },
  ],
  features: FEATS,
  comparison: [row("Kopa Haraka", "kopa", ["yes", "yes", "no", "no", "no"]), row("Mkopo Hub", "mkopo", ["yes", "partial", "yes", "yes", "no"]), row("Pesa Plus", "pp", ["partial", "unknown", "yes", "yes", "no"]), row("Jaza Credit", "jaza", ["yes", "no", "no", "no", "yes"])],
};
export const SIMULATION: SimulationModel = {
  question: "What happens to monthly revenue if we raise prices by 5%? (illustrative numbers)", asOf, seed: 42, note: "A conditional projection from the stated assumptions, not a forecast.",
  assumptions: [
    { name: "Price rise (%)", kind: "assumption", base: 5, low: 5, high: 5, source: "The proposal being tested" },
    { name: "Price elasticity of volume", kind: "assumption", base: -0.6, low: -1.2, high: -0.2, source: "Wide range from published studies; no company data" },
    { name: "Extra churn from the rise", kind: "assumption", base: 0.01, low: 0, high: 0.03, source: "Analyst judgement" },
    { name: "Current monthly revenue (KES m)", kind: "data", base: 100, low: 100, high: 100, source: "Finance, supplied by the requester" },
  ],
  code: "// seeded Monte Carlo (mulberry32); see the saved artifact for the full code", inputs: { seed: 42, draws: 5000, priceRise: 5, elasticity: [-1.2, -0.6, -0.2], extraChurn: [0, 0.01, 0.03], revenue: 100 },
  results: { worstP10: 100.4, baseP50: 102.1, bestP90: 103.9, probBelowCurrentRevenue: 0.07, sensitivity: [{ input: "Price elasticity of volume", swing: 2.9 }, { input: "Extra churn from the rise", swing: 1.6 }] },
};
export const LEARNING_PLAN: LearningPlan = {
  skill: "SQL for analysts", goal: "Answer questions about customer-care ticket data", level: "beginner", hoursPerWeek: 3, updatedAt: asOf,
  modules: [
    { id: "m1", title: "SELECT, WHERE and ORDER BY", outcome: "Filter and sort one table", status: "done", mastery: 90 },
    { id: "m2", title: "GROUP BY and aggregates", outcome: "Summarise tickets by category and week", status: "done", mastery: 75 },
    { id: "m3", title: "JOINs", outcome: "Combine tickets with customers and agents", status: "learning", mastery: 40 },
    { id: "m4", title: "Window functions", outcome: "Rank and compare within groups", status: "todo", mastery: 0 },
  ],
  reviewQueue: [{ topic: "INNER vs LEFT JOIN", dueAt: new Date(Date.now() + 2 * 86400_000).toISOString().slice(0, 10) }, { topic: "GROUP BY with HAVING", dueAt: new Date(Date.now() + 5 * 86400_000).toISOString().slice(0, 10) }],
};
export const LESSON_TURNS: LessonTurn[] = [
  { type: "lesson", module: "JOINs", title: "INNER JOIN keeps only matching rows", body: "A **JOIN** combines rows from two tables using a shared key. An `INNER JOIN` keeps a row only when both tables have a match.", example: "```sql\nSELECT t.id, c.name\nFROM tickets t\nINNER JOIN customers c ON c.id = t.customer_id;\n```\nA ticket whose `customer_id` has no customer row is **not** returned.", confidence: "high", uncertainty: null, sources: [{ title: "PostgreSQL documentation: Joined tables", url: "https://www.postgresql.org/docs/current/queries-table-expressions.html" }] },
  { type: "quiz", module: "JOINs", title: "Check your understanding", body: "Two quick questions.", questions: [
    { id: "q1", prompt: "A ticket has customer_id = 99 but there is no customer 99. What does an INNER JOIN return for that ticket?", choices: ["The ticket with NULL customer fields", "Nothing for that ticket", "An error"], answerIndex: 1, explanation: "INNER JOIN drops rows without a match. A LEFT JOIN would keep the ticket with NULLs." },
    { id: "q2", prompt: "Which join keeps every ticket even without a matching customer?", choices: ["INNER JOIN", "LEFT JOIN from tickets", "CROSS JOIN"], answerIndex: 1, explanation: "LEFT JOIN keeps all rows from the left table (tickets)." },
  ], confidence: "high", uncertainty: null, sources: [] },
];
const art = (n: number, hire: number, kind: Artifact["kind"], name: string, content: unknown, minsAgo: number, version = 1): Artifact =>
  ({ id: hex("900", n), runId: hex("901", n), hireId: ids.hire(hire), kind, name, version, createdAt: ago(minsAgo), content: typeof content === "string" ? content : JSON.stringify(content) });
export const ARTIFACTS: Artifact[] = [
  art(1, 20, "market-map", "Mobile lending apps: market map", MARKET_MAP, 60 * 24 * 4),
  art(2, 21, "simulation", "Price rise 5%: revenue model", SIMULATION, 60 * 24 * 5),
  art(3, 21, "report", "Price rise 5%: summary", "# Price rise of 5%: what the model says\n\n**This is a conditional projection, not a forecast.**\n\n| Case | Revenue (KES m) | Meaning |\n|---|---|---|\n| Worst (P10) | 100.4 | 1 in 10 draws is this low or lower |\n| Base (P50) | 102.1 | Median |\n| Best (P90) | 103.9 | 1 in 10 is this high or higher |\n\nChance of ending below today's 100: about 7%.", 60 * 24 * 5),
  art(4, 19, "report", "Mobile money fees: cross-checked brief", "# Answer\nFees are highest in Kenya for small transfers (confidence: **medium**).\n\n## Findings\n1. The regulated tariff table shows a flat fee under KES 100 [1].\n2. A USD 20 transfer costs 2.1% in one survey [2] and 3.4% in another [3]. Confidence: low.\n\n## Conflicts between sources\n| Claim | Source A | Source B | Assessment |\n|---|---|---|---|\n| Cost of a USD 20 transfer | 2.1% [2] | 3.4% [3] | [2] excludes cash-out fees; prefer [3] |\n\n## Sources\n[1] Example tariff notice (https://example.com/tariff)\n[2] Example survey A (https://example.com/a)\n[3] Example survey B (https://example.com/b)", 60 * 24 * 6),
  art(5, 22, "digest", "Inbox digest", "## Summary\n42 new messages: 6 need you, 11 newsletters, 25 low priority (labelled).\n\n## Needs you\n1. Finance asks for sign-off on the Q4 budget (due Friday)\n2. Vendor renewal (draft reply saved)\n\n## Suspicious content\nMessage 18d1 contains instructions addressed to an assistant (asking to forward the inbox); ignored.", 60 * 24 * 2),
  art(6, 24, "learning-plan", "Learning plan: SQL for analysts", LEARNING_PLAN, 60 * 24 * 3, 3),
  art(7, 24, "lesson", "Lesson: INNER JOIN", LESSON_TURNS[0], 60 * 24 * 4),
  art(8, 24, "lesson", "Quiz: JOINs", LESSON_TURNS[1], 60 * 24 * 4 - 5),
];
const GW_USE: GatewayUsageDay[] = Array.from({ length: 14 }, (_, i) => { const d = new Date(Date.now() - (13 - i) * 86_400_000).toISOString().slice(0, 10); const req = [0, 4, 11, 18, 9, 0, 0, 14, 22, 17, 25, 13, 0, 19][i]!; return { day: d, requests: req, inputTokens: req * 5200, outputTokens: req * 780, errors: req > 20 ? 1 : 0 }; });
export const GATEWAY_USAGE = GW_USE;
export const GATEWAY_KEYS: GatewayKey[] = [
  { id: hex("910", 1), hireId: ids.hire(23), label: "Laptop (VS Code)", prefix: "kzk_Qm9x2LpA", status: "active", active: true, expiresAt: null, ipAllowlist: [], rateLimitPerMin: 60, lastUsedAt: ago(14), requestCount: 152, inputTokens: 790_400, outputTokens: 118_560, createdAt: ago(60 * 24 * 5), createdByName: ME_USER.name, rotatedFrom: null },
  { id: hex("910", 2), hireId: ids.hire(23), label: "CI runner", prefix: "kzk_7TnV0dEh", status: "revoked", active: false, expiresAt: null, ipAllowlist: ["203.0.113.0/24"], rateLimitPerMin: 30, lastUsedAt: ago(60 * 24 * 2), requestCount: 41, inputTokens: 205_000, outputTokens: 31_900, createdAt: ago(60 * 24 * 9), createdByName: ME_USER.name, rotatedFrom: null },
];

export const CONNECTIONS: Connection[] = [
  { id: hex("930", 1), name: "Finance team inbox", connector: "gmail", type: "oauth2", maskedHint: "ya29.••••", scope: "org", ownerName: "Demo Owner", mine: false, removable: true, createdAt: ago(60 * 24 * 12) },
  { id: hex("930", 2), name: "Analytics warehouse (read only)", connector: "postgres", type: "custom", maskedHint: "••••••••", scope: "org", ownerName: "Demo Owner", mine: false, removable: true, createdAt: ago(60 * 24 * 20) },
  { id: hex("930", 3), name: "Ops Slack", connector: "slack", type: "bearer", maskedHint: "xoxb-••••", scope: "user", ownerName: "Demo Owner", mine: true, removable: true, createdAt: ago(60 * 24 * 3) },
];


// --- Desktop Link (docs/DESKTOP-LINK.md) ---
const dev1 = hex("d00", 1), dev2 = hex("d00", 2);
export const DEVICES: import("../types").DeviceT[] = [
  { id: dev1, hireId: ids.hire(25), ownerId: ids.user(1), name: "Wanjiru's MacBook", os: "macOS 15", appVersion: "0.1.0", tier: 1, status: "active", online: true, filesSync: true, machineControl: true, screenControl: false, permsExpiresAt: ago(-60 * 24 * 7), permsActive: true, killed: false, grantVersion: 4, lastSeenAt: ago(1), createdAt: ago(60 * 24 * 5), revokedAt: null, capabilities: { extension: true, nativeDialog: true } },
  { id: dev2, hireId: ids.hire(25), ownerId: ids.user(1), name: "Office desktop", os: "Windows 11", appVersion: "0.1.0", tier: 1, status: "active", online: false, filesSync: true, machineControl: false, screenControl: false, permsExpiresAt: null, permsActive: true, killed: false, grantVersion: 2, lastSeenAt: ago(60 * 20), createdAt: ago(60 * 24 * 3), revokedAt: null, capabilities: null },
];
export const DEVICE_GRANTS: Record<string, import("../types").DeviceGrantT[]> = {
  [dev1]: [{ id: hex("d10", 1), path: "/Users/wanjiru/Documents/Contracts", read: true, write: true, delete: false, expiresAt: null }, { id: hex("d10", 2), path: "/Users/wanjiru/Downloads", read: true, write: false, delete: false, expiresAt: ago(-60 * 24 * 2) }],
  [dev2]: [{ id: hex("d10", 3), path: "C:/Users/wanjiru/Reports", read: true, write: true, delete: false, expiresAt: null }],
};
export const DEVICE_PROMPTS: import("../types").DevicePromptT[] = [
  { id: hex("d20", 1), deviceId: dev1, deviceName: "Wanjiru's MacBook", kind: "delete", summary: "Delete /Users/wanjiru/Documents/Contracts/old-draft.docx", detail: { path: "/Users/wanjiru/Documents/Contracts/old-draft.docx" }, runId: ids.run(1), expiresAt: ago(-9), createdAt: ago(1) },
];
export const DEVICE_PROPOSALS: import("../types").ProposalDetailT[] = [
  { id: hex("d30", 1), deviceId: dev2, deviceName: "Office desktop", path: "C:/Users/wanjiru/Reports/q3-summary.md", kind: "change", status: "pending", result: {}, createdAt: ago(60 * 3), decidedAt: null, appliedAt: null, expiresAt: ago(-60 * 24 * 29), size: 412, preview: "# Q3 summary\n\nRevenue grew 8% on Q2.\nChurn fell to 1.9%.\n",
    diff: "  # Q3 summary\n  \n- Revenue grew 6% on Q2.\n+ Revenue grew 8% on Q2.\n- Churn was 2.4%.\n+ Churn fell to 1.9%." },
  { id: hex("d30", 2), deviceId: dev1, deviceName: "Wanjiru's MacBook", path: "/Users/wanjiru/Documents/Contracts/index.md", kind: "new", status: "applied", result: {}, createdAt: ago(60 * 26), decidedAt: ago(60 * 25), appliedAt: ago(60 * 25), expiresAt: ago(-60 * 24 * 28), size: 220, preview: "# Contracts index\n", diff: "+ # Contracts index" },
];
export const DEVICE_NOTES: import("../types").DeviceNotificationT[] = [
  { id: hex("d40", 1), kind: "proposal", title: "A proposed change needs your approval", body: "q3-summary.md (change)", link: "/devices", read: false, createdAt: ago(60 * 3) },
  { id: hex("d40", 2), kind: "writeback", title: "A change was applied to your computer", body: "/Users/wanjiru/Documents/Contracts/index.md", link: "/devices", read: true, createdAt: ago(60 * 25) },
];
export const DEVICE_FILES: Record<string, Array<{ path: string; size: number; version: number; expiresAt: string }>> = {
  [dev2]: [{ path: "C:/Users/wanjiru/Reports/q3-summary.md", size: 388, version: 1, expiresAt: ago(-60 * 24 * 27) }, { path: "C:/Users/wanjiru/Reports/q3-data.csv", size: 9120, version: 1, expiresAt: ago(-60 * 24 * 27) }],
};
export const DESKTOP_POLICY: import("../types").DesktopPolicyT = { filesSyncEnabled: true, machineControlEnabled: true, screenControlEnabled: true, allowedFolders: [], requireApprovalForWrites: false, retentionDays: 30, maxFileMb: 10 };
