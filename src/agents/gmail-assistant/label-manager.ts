/**
 * Gmail Label Taxonomy Manager — Phase 6 of GMAIL_ASSISTANT_AGENT_ROADMAP.md.
 *
 * Handles discovery, idempotent creation, and caching of the standard AI/* taxonomy labels in Gmail.
 * Supports reusing existing user labels and avoids redundant API round trips.
 */
import type { GmailClient, GmailLabel } from "../../tools/gmail/gmail-client.js";
import { DEFAULT_LABEL_TAXONOMY } from "./policy.js";

export class LabelManager {
  private cache: Map<string, string> = new Map(); // lowercase label name -> labelId
  private fullLabels: Map<string, GmailLabel> = new Map(); // labelId -> GmailLabel
  private loaded = false;

  constructor(
    private readonly client: GmailClient,
    private readonly customTaxonomy?: Partial<typeof DEFAULT_LABEL_TAXONOMY>,
  ) {}

  /**
   * Loads all mailbox labels from Gmail and populates the in-memory cache.
   */
  async loadLabels(signal?: AbortSignal, forceRefresh = false): Promise<Map<string, string>> {
    if (this.loaded && !forceRefresh) {
      return this.cache;
    }

    const labels = await this.client.listLabels(signal);
    this.cache.clear();
    this.fullLabels.clear();

    for (const l of labels) {
      this.cache.set(l.name.toLowerCase(), l.id);
      this.fullLabels.set(l.id, l);
    }
    this.loaded = true;
    return this.cache;
  }

  /**
   * Resolves a label display name to its Gmail label ID, or undefined if not found.
   */
  getLabelId(name: string): string | undefined {
    return this.cache.get(name.toLowerCase());
  }

  /**
   * Resolves a Gmail label ID to its display name, or undefined if not found.
   */
  getLabelName(id: string): string | undefined {
    return this.fullLabels.get(id)?.name;
  }

  /**
   * Ensures all taxonomy labels (or custom overrides) exist in the user's mailbox.
   * Creates missing labels with `labelListVisibility: "labelShow"` and `messageListVisibility: "show"`.
   * Reuses existing user labels where available.
   */
  async ensureTaxonomy(signal?: AbortSignal): Promise<Map<string, string>> {
    await this.loadLabels(signal);

    const taxonomy = { ...DEFAULT_LABEL_TAXONOMY, ...this.customTaxonomy };
    const requiredNames = Object.values(taxonomy);

    for (const name of requiredNames) {
      if (!this.cache.has(name.toLowerCase())) {
        try {
          const created = await this.client.createLabel(
            {
              name,
              labelListVisibility: "labelShow",
              messageListVisibility: "show",
            },
            signal,
          );
          this.cache.set(created.name.toLowerCase(), created.id);
          this.fullLabels.set(created.id, created);
        } catch (err) {
          // In case label was created concurrently, refresh labels
          await this.loadLabels(signal, true);
          if (!this.cache.has(name.toLowerCase())) {
            throw err;
          }
        }
      }
    }

    return this.cache;
  }

  /**
   * Maps an array of label display names to their Gmail label IDs.
   * Auto-creates missing labels when autoCreate is true (default true).
   */
  async resolveLabelIds(
    names: string[],
    autoCreate = true,
    signal?: AbortSignal,
  ): Promise<string[]> {
    if (!this.loaded) {
      await this.loadLabels(signal);
    }

    const ids: string[] = [];
    for (const name of names) {
      let id = this.cache.get(name.toLowerCase());
      if (
        !id &&
        ["INBOX", "UNREAD", "STARRED", "IMPORTANT", "SPAM", "TRASH"].includes(
          name.toUpperCase(),
        )
      ) {
        id = name.toUpperCase();
      } else if (!id && autoCreate) {
        try {
          const created = await this.client.createLabel(
            {
              name,
              labelListVisibility: "labelShow",
              messageListVisibility: "show",
            },
            signal,
          );
          id = created.id;
          this.cache.set(created.name.toLowerCase(), created.id);
          this.fullLabels.set(created.id, created);
        } catch (err) {
          await this.loadLabels(signal, true);
          id = this.cache.get(name.toLowerCase());
          if (!id) {
            throw err;
          }
        }
      }
      if (id) {
        ids.push(id);
      }
    }
    return ids;
  }
}
