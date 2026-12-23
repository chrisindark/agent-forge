/**
 * Typed HTTP client for the Google Gmail REST API v1.
 *
 * Isolated under `tools/gmail/` to keep `core/` provider- and auth-agnostic.
 * Handles Bearer token injection and optional OAuth2 refresh-token exchange.
 */

import { redactText } from "../../core/redact.js";

export interface GmailClientOptions {
  /** Static Bearer access token, if already known. */
  accessToken?: string;
  /** OAuth2 Client ID (for token refresh). */
  clientId?: string;
  /** OAuth2 Client Secret (for token refresh). */
  clientSecret?: string;
  /** OAuth2 Refresh Token (for token refresh). */
  refreshToken?: string;
  /** Injectable for tests; defaults to global fetch. */
  fetchImpl?: typeof fetch;
  /** Per-request timeout in milliseconds (default 15,000). */
  timeoutMs?: number;
  /** OAuth token revocation endpoint (default: Google's). */
  revokeUrl?: string;
  /** Called after a successful access-token refresh so rotated tokens can be persisted. */
  onTokenRefresh?: (tokens: { accessToken: string; refreshToken?: string }) => void | Promise<void>;
  /** Called before each Gmail API request (quota/usage accounting hooks). */
  onRequest?: (info: { method: string; path: string }) => void | Promise<void>;
}

export class GmailError extends Error {
  public readonly status: number;
  public readonly fatal: boolean;

  constructor(status: number, message: string, fatal = false) {
    super(`Gmail API Error (${status}): ${redactText(message)}`);
    this.name = "GmailError";
    this.status = status;
    // 401 (bad credentials) and 403 (insufficient scopes) are fatal configuration errors
    this.fatal = fatal || status === 401 || status === 403;
  }
}

export interface GmailProfile {
  emailAddress: string;
  messagesTotal?: number;
  threadsTotal?: number;
  historyId?: string;
}

export interface GmailThreadSummary {
  id: string;
  snippet: string;
  historyId?: string;
}

export interface GmailListThreadsResponse {
  threads?: GmailThreadSummary[];
  nextPageToken?: string;
  resultSizeEstimate?: number;
}

export interface GmailMessageHeader {
  name: string;
  value: string;
}

export interface GmailMessageSummary {
  id: string;
  threadId: string;
}

export interface GmailListMessagesResponse {
  messages?: GmailMessageSummary[];
  nextPageToken?: string;
  resultSizeEstimate?: number;
}

export interface GmailListMessagesOptions {
  query?: string;
  maxResults?: number;
  pageToken?: string;
  labelIds?: string[];
  includeSpamTrash?: boolean;
}

export interface GmailRawMessagePart {
  partId?: string;
  mimeType?: string;
  filename?: string;
  headers?: GmailMessageHeader[];
  body?: { size: number; data?: string };
  parts?: GmailRawMessagePart[];
}

export interface GmailRawMessage {
  id: string;
  threadId: string;
  labelIds?: string[];
  snippet?: string;
  historyId?: string;
  internalDate?: string;
  payload?: GmailRawMessagePart;
  sizeEstimate?: number;
}

export interface GmailMessageDetail {
  id: string;
  threadId: string;
  snippet: string;
  subject?: string;
  from?: string;
  to?: string;
  date?: string;
  labelIds?: string[];
  body?: string;
  headers?: Record<string, string>;
  internalDate?: string;
  sizeEstimate?: number;
}

export interface GmailLabel {
  id: string;
  name: string;
  type?: "system" | "user" | string;
  messageListVisibility?: string;
  labelListVisibility?: string;
}

export interface GmailCreateLabelOptions {
  name: string;
  labelListVisibility?: "labelShow" | "labelShowIfUnread" | "labelHide" | string;
  messageListVisibility?: "show" | "hide" | string;
}

export interface GmailModifyMessageOptions {
  addLabelIds?: string[];
  removeLabelIds?: string[];
}

export interface GmailModifyMessageResponse {
  id: string;
  threadId: string;
  labelIds: string[];
}

export function parseHeaders(headers?: GmailMessageHeader[]): {
  headerMap: Record<string, string>;
  subject?: string;
  from?: string;
  to?: string;
  date?: string;
} {
  const headerMap: Record<string, string> = {};
  if (!headers) return { headerMap };

  for (const h of headers) {
    headerMap[h.name.toLowerCase()] = h.value;
  }

  return {
    headerMap,
    subject: headerMap["subject"],
    from: headerMap["from"],
    to: headerMap["to"],
    date: headerMap["date"],
  };
}

export function extractBodyFromPayload(payload?: GmailRawMessagePart): string | undefined {
  if (!payload) return undefined;

  const decodeData = (data?: string): string | undefined => {
    if (!data) return undefined;
    try {
      return Buffer.from(data, "base64url").toString("utf-8");
    } catch {
      try {
        return Buffer.from(data.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf-8");
      } catch {
        return undefined;
      }
    }
  };

  // Direct single-part text/plain
  if (payload.mimeType?.startsWith("text/plain") && payload.body?.data) {
    const text = decodeData(payload.body.data);
    if (text) return text;
  }

  // Recursive search in multipart
  let plainCandidate: string | undefined;
  let htmlCandidate: string | undefined;

  const searchParts = (parts?: GmailRawMessagePart[]) => {
    if (!parts) return;
    for (const part of parts) {
      if (part.mimeType?.startsWith("text/plain") && part.body?.data) {
        const decoded = decodeData(part.body.data);
        if (decoded && !plainCandidate) plainCandidate = decoded;
      } else if (part.mimeType?.startsWith("text/html") && part.body?.data) {
        const decoded = decodeData(part.body.data);
        if (decoded && !htmlCandidate) htmlCandidate = decoded;
      }
      if (part.parts) {
        searchParts(part.parts);
      }
    }
  };

  searchParts(payload.parts);

  if (plainCandidate) return plainCandidate;

  // Fallback to top-level body data
  if (payload.body?.data) {
    const decoded = decodeData(payload.body.data);
    if (decoded) return decoded;
  }

  // Fallback to HTML without tags
  if (htmlCandidate) {
    return htmlCandidate
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  }

  return undefined;
}

export class GmailClient {
  private accessToken?: string;
  private readonly clientId?: string;
  private readonly clientSecret?: string;
  private refreshToken?: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly revokeUrl: string;
  private readonly onTokenRefresh?: GmailClientOptions["onTokenRefresh"];
  private readonly onRequest?: GmailClientOptions["onRequest"];
  private readonly baseUrl = "https://gmail.googleapis.com/gmail/v1/users/me";
  private readonly tokenUrl = "https://oauth2.googleapis.com/token";

  constructor(opts: GmailClientOptions) {
    this.accessToken = opts.accessToken;
    this.clientId = opts.clientId;
    this.clientSecret = opts.clientSecret;
    this.refreshToken = opts.refreshToken;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.timeoutMs = opts.timeoutMs ?? 15_000;
    this.revokeUrl = opts.revokeUrl ?? "https://oauth2.googleapis.com/revoke";
    this.onTokenRefresh = opts.onTokenRefresh;
    this.onRequest = opts.onRequest;
  }

  /**
   * Returns a valid access token, refreshing if necessary when refresh credentials are present.
   */
  async getEffectiveToken(signal?: AbortSignal): Promise<string> {
    if (this.accessToken) {
      return this.accessToken;
    }

    if (this.refreshToken && this.clientId && this.clientSecret) {
      const refreshed = await this.refreshAccessToken(signal);
      this.accessToken = refreshed;
      return refreshed;
    }

    throw new GmailError(
      401,
      "No Gmail access token or refresh token configured. Please provide an accessToken or OAuth2 credentials.",
    );
  }

  /**
   * Exchanges an OAuth2 refresh token for a fresh access token.
   */
  private async refreshAccessToken(signal?: AbortSignal): Promise<string> {
    if (signal?.aborted) {
      throw new GmailError(0, "Gmail token refresh aborted");
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    const onAbort = () => controller.abort();
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) controller.abort();

    try {
      const body = new URLSearchParams({
        client_id: this.clientId!,
        client_secret: this.clientSecret!,
        refresh_token: this.refreshToken!,
        grant_type: "refresh_token",
      });

      const res = await this.fetchImpl(this.tokenUrl, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: body.toString(),
        signal: controller.signal,
      });

      if (!res.ok) {
        const text = await res.text().catch(() => "");
        const invalidGrant = text.includes("invalid_grant");
        throw new GmailError(
          res.status,
          invalidGrant
            ? "Gmail OAuth refresh token is invalid or revoked (invalid_grant). Reconnect the account."
            : `Failed to refresh OAuth token: ${text || res.statusText}`,
          invalidGrant,
        );
      }

      const json = (await res.json()) as { access_token?: string; refresh_token?: string };
      if (!json.access_token) {
        throw new GmailError(500, "Token response did not include access_token");
      }
      if (json.refresh_token) {
        this.refreshToken = json.refresh_token;
      }
      await this.onTokenRefresh?.({
        accessToken: json.access_token,
        refreshToken: json.refresh_token,
      });

      return json.access_token;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  }

  /**
   * Revokes an OAuth token (refresh token preferred so the grant is invalidated).
   * Google returns 200 for a revoked token; errors are surfaced as GmailError.
   */
  async revokeToken(token: string, signal?: AbortSignal): Promise<void> {
    if (!token) return;
    if (signal?.aborted) throw new GmailError(0, "Gmail token revocation aborted");
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    const onAbort = () => controller.abort();
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) controller.abort();

    try {
      const res = await this.fetchImpl(this.revokeUrl, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ token }).toString(),
        signal: controller.signal,
      });
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        throw new GmailError(res.status, text || res.statusText);
      }
    } catch (err) {
      if ((err as Error).name === "AbortError") {
        throw new GmailError(
          0,
          signal?.aborted ? "Gmail token revocation aborted" : "Gmail token revocation timed out",
        );
      }
      throw err;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  }

  /**
   * Retrieve the authenticated Gmail account profile (email address, message counts).
   */
  async getProfile(signal?: AbortSignal): Promise<GmailProfile> {
    return this.request<GmailProfile>("/profile", signal);
  }

  /**
   * Search email threads matching a Gmail search query (e.g. `is:unread`, `from:boss`).
   */
  async searchThreads(
    opts: { query: string; maxResults?: number },
    signal?: AbortSignal,
  ): Promise<GmailThreadSummary[]> {
    const params = new URLSearchParams({
      q: opts.query,
      maxResults: String(opts.maxResults ?? 5),
    });

    const res = await this.request<GmailListThreadsResponse>(
      `/threads?${params.toString()}`,
      signal,
    );
    return res.threads ?? [];
  }

  /**
   * List email messages matching search criteria.
   */
  async listMessages(
    opts?: GmailListMessagesOptions,
    signal?: AbortSignal,
  ): Promise<GmailListMessagesResponse> {
    const params = new URLSearchParams();
    if (opts?.query) params.set("q", opts.query);
    if (opts?.maxResults !== undefined) params.set("maxResults", String(opts.maxResults));
    if (opts?.pageToken) params.set("pageToken", opts.pageToken);
    if (opts?.includeSpamTrash) params.set("includeSpamTrash", "true");
    if (opts?.labelIds) {
      for (const id of opts.labelIds) {
        params.append("labelIds", id);
      }
    }

    const queryStr = params.toString();
    const path = `/messages${queryStr ? `?${queryStr}` : ""}`;
    const res = await this.request<GmailListMessagesResponse>(path, signal);
    return {
      messages: res.messages ?? [],
      nextPageToken: res.nextPageToken,
      resultSizeEstimate: res.resultSizeEstimate,
    };
  }

  /**
   * Retrieve details of a specific message by ID.
   */
  async getMessage(
    id: string,
    opts?: { format?: "full" | "metadata" | "minimal" },
    signal?: AbortSignal,
  ): Promise<GmailMessageDetail> {
    const format = opts?.format ?? "full";
    const path = `/messages/${encodeURIComponent(id)}?format=${format}`;
    const raw = await this.request<GmailRawMessage>(path, signal);
    const { headerMap, subject, from, to, date } = parseHeaders(raw.payload?.headers);
    const body = extractBodyFromPayload(raw.payload);

    return {
      id: raw.id,
      threadId: raw.threadId,
      labelIds: raw.labelIds ?? [],
      snippet: raw.snippet ?? "",
      subject,
      from,
      to,
      date,
      body,
      headers: headerMap,
      internalDate: raw.internalDate,
      sizeEstimate: raw.sizeEstimate,
    };
  }

  /**
   * List all labels in the mailbox.
   */
  async listLabels(signal?: AbortSignal): Promise<GmailLabel[]> {
    const res = await this.request<{ labels?: GmailLabel[] }>("/labels", signal);
    return res.labels ?? [];
  }

  /**
   * Create a new label in the mailbox.
   */
  async createLabel(opts: GmailCreateLabelOptions, signal?: AbortSignal): Promise<GmailLabel> {
    return this.request<GmailLabel>(
      "/labels",
      {
        method: "POST",
        body: JSON.stringify({
          name: opts.name,
          labelListVisibility: opts.labelListVisibility ?? "labelShow",
          messageListVisibility: opts.messageListVisibility ?? "show",
        }),
      },
      signal,
    );
  }

  /**
   * Apply or remove labels on an email message.
   */
  async modifyMessage(
    id: string,
    opts: GmailModifyMessageOptions,
    signal?: AbortSignal,
  ): Promise<GmailModifyMessageResponse> {
    const res = await this.request<GmailModifyMessageResponse>(
      `/messages/${encodeURIComponent(id)}/modify`,
      {
        method: "POST",
        body: JSON.stringify({
          addLabelIds: opts.addLabelIds ?? [],
          removeLabelIds: opts.removeLabelIds ?? [],
        }),
      },
      signal,
    );
    return {
      id: res.id,
      threadId: res.threadId,
      labelIds: res.labelIds ?? [],
    };
  }

  /**
   * Low-level authenticated request helper against Gmail REST API.
   * Supports both `(path, signal)` and `(path, init, signal)`.
   */
  async request<T>(
    path: string,
    initOrSignal?: RequestInit | AbortSignal,
    maybeSignal?: AbortSignal,
    isRetry = false,
  ): Promise<T> {
    const init: RequestInit =
      initOrSignal instanceof AbortSignal ? { method: "GET" } : (initOrSignal ?? { method: "GET" });
    const signal: AbortSignal | undefined =
      initOrSignal instanceof AbortSignal ? initOrSignal : maybeSignal;

    if (signal?.aborted) {
      throw new GmailError(0, `Gmail request aborted: ${path}`);
    }
    const token = await this.getEffectiveToken(signal);
    await this.onRequest?.({ method: init.method ?? "GET", path });

    const url = `${this.baseUrl}${path}`;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    const onAbort = () => controller.abort();
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) controller.abort();

    let res: Response;
    try {
      res = await this.fetchImpl(url, {
        ...init,
        method: init.method ?? "GET",
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/json",
          ...(init.body ? { "Content-Type": "application/json" } : {}),
          ...(init.headers ?? {}),
        },
        signal: controller.signal,
      });
    } catch (err) {
      if ((err as Error).name === "AbortError") {
        throw new GmailError(
          0,
          signal?.aborted
            ? `Gmail request aborted: ${path}`
            : `Gmail request timed out after ${this.timeoutMs}ms: ${path}`,
        );
      }
      throw err;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }

    // Auto-refresh token once if 401 unauthorized and refresh credentials exist
    if (res.status === 401 && !isRetry && this.refreshToken && this.clientId && this.clientSecret) {
      this.accessToken = undefined;
      return this.request<T>(path, init, signal, true);
    }

    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new GmailError(res.status, text || res.statusText);
    }

    if (res.status === 204) {
      return undefined as T;
    }

    return (await res.json()) as T;
  }
}
