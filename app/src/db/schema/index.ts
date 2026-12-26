/* ================================
   SCHEMA INDEX
   -------------------------------
   Central export file for all database schemas.
=================================== */

// Shared types and constants
export * from "./types";

// Auth tables
export * from "./auth";
export { apikey as apiKey } from "./auth";

// OAuth 2.1 / MCP authorization server tables
export * from "./oauth";

// Organization and project tables
export * from "./organization";

// Test tables
export * from "./test";

// Requirement tables
export * from "./requirement";

// Job and run tables
export * from "./job";

// K6 performance runs
export * from "./k6Runs";

// Monitor tables
export * from "./monitor";

// Monitor aggregates for long-term metrics
export * from "./monitor-aggregates";
export * from "./monitor-cycles";
export * from "./monitor-group-evaluations";
export * from "./monitor-incident-signals";

// Notification and alert tables
export * from "./notification";

// Tag tables
export * from "./tag";

// Report tables
export * from "./report";

// Status page tables
export * from "./statusPage";
export * from "./maintenance";

// On-call tables
export * from "./on-call";

// Audit log tables
export * from "./audit";

// Plan limits for subscription billing
export * from "./plan-limits";

// Billing and usage tracking
export * from "./billing";

// Location management (instance-wide locations + per-project restrictions)
export * from "./locations";

// AI SRE service topology, incidents, evidence, connectors, and chat
export * from "./sre";

// Device authorization grants for CLI login
export * from "./deviceAuthorization";

export * from "./execution-entitlements";
export * from './run-callback';

// Background purge jobs
export * from "./deletion";

// Project setup (onboarding) state and user preferences
export * from "./project-setup";

// How users found Supercheck (campaign tags and the optional signup question)
export * from "./user-attribution";

// Phones signed in to the mobile app, and the alerts sent to them
export * from "./mobile";
// Onboarding email send record, and who agreed to setup emails
export * from "./lifecycle-emails";
