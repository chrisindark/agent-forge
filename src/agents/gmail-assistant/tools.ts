/**
 * Binds Gmail tools for the Gmail Assistant agent — Phase 4 of GMAIL_ASSISTANT_AGENT_ROADMAP.md.
 */
import type { AnyToolDef } from "../../core/types.js";
import {
  type GmailClient,
  createGmailSearchTool,
  createListEmailsTool,
  createGetEmailTool,
  createListLabelsTool,
  createCreateLabelTool,
  createApplyLabelTool,
  createMarkEmailReadTool,
  createMarkEmailUnreadTool,
} from "../../tools/gmail/index.js";

export function createGmailAssistantTools(client: GmailClient): AnyToolDef[] {
  return [
    createGmailSearchTool(client),
    createListEmailsTool(client),
    createGetEmailTool(client),
    createListLabelsTool(client),
    createCreateLabelTool(client),
    createApplyLabelTool(client),
    createMarkEmailReadTool(client),
    createMarkEmailUnreadTool(client),
  ];
}
