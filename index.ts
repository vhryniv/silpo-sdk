import {
  auth,
  createMCPClient,
  UnauthorizedError,
  type CallToolResult,
  type ListToolsResult,
  type MCPClient,
  type OAuthClientInformation,
  type OAuthClientProvider,
  type OAuthTokens,
} from "@ai-sdk/mcp";
import { homedir } from "node:os";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { createServer, type Server } from "node:http";
import { randomBytes } from "node:crypto";
import { exec } from "node:child_process";
import { promisify } from "node:util";
import { SILPO_TOOL_NAMES } from "./generated-tool-names.ts";

const execAsync = promisify(exec);

export const SILPO_MCP_URL = "https://mcp.silpo.ua/mcp";
export type SilpoToolArguments = Record<string, unknown>;

export interface SilpoClientOptions {
  accessToken?: string;
  authProvider?: OAuthClientProvider;
  url?: string | URL;
  clientName?: string;
  clientVersion?: string;
  requestInit?: RequestInit;
  authFile?: string;
}

type StoredAuth = {
  clientInformation?: OAuthClientInformation;
  tokens?: OAuthTokens;
  codeVerifier?: string;
  state?: string;
};

/** Persistent OAuth provider for local scripts. */
export class SilpoLocalAuth implements OAuthClientProvider {
  private readonly file: string;
  private readonly redirect: string;
  private data: StoredAuth = {};
  private server?: Server;
  private authorizationCode?: string;
  private callbackState?: string;
  private callback?: Promise<string>;
  private resolveCallback?: (code: string) => void;

  constructor(file = `${homedir()}/.silpo/auth.json`, port = 38471) {
    this.file = file;
    this.redirect = `http://127.0.0.1:${port}/oauth/callback`;
  }

  get redirectUrl(): string { return this.redirect; }
  get clientMetadata() {
    return {
      client_name: "silpo-sdk",
      redirect_uris: [this.redirect] as string[],
      grant_types: ["authorization_code", "refresh_token"] as string[],
      response_types: ["code"] as string[],
      token_endpoint_auth_method: "none",
    } as const;
  }
  async clientInformation() { await this.load(); return this.data.clientInformation; }
  async saveClientInformation(info: OAuthClientInformation) { this.data.clientInformation = info; await this.save(); }
  async tokens() { await this.load(); return this.data.tokens; }
  async saveTokens(tokens: OAuthTokens) { this.data.tokens = tokens; await this.save(); }
  async state() { return randomBytes(16).toString("hex"); }
  async saveState(state: string) { this.data.state = state; await this.save(); }
  async storedState() { await this.load(); return this.data.state; }
  async saveCodeVerifier(verifier: string) { this.data.codeVerifier = verifier; await this.save(); }
  async codeVerifier() { await this.load(); return this.data.codeVerifier ?? ""; }

  async invalidateCredentials(scope: "all" | "client" | "tokens" | "verifier") {
    await this.load();
    switch (scope) {
      case "all":
        this.data = {};
        break;
      case "client":
        delete this.data.clientInformation;
        break;
      case "tokens":
        delete this.data.tokens;
        break;
      case "verifier":
        delete this.data.codeVerifier;
        break;
    }
    await this.save();
  }

  async redirectToAuthorization(url: URL) {
    await this.startCallbackServer();
    this.callback = new Promise(resolve => { this.resolveCallback = resolve; });
    await execAsync(`open ${JSON.stringify(url.toString())}`);
    this.authorizationCode = await this.callback;
    await this.stopCallbackServer();
  }

  async waitForAuthorization() {
    if (!this.authorizationCode) throw new Error("Silpo authorization did not return a code");
    return this.authorizationCode;
  }

  get authorizationCallbackState() { return this.callbackState; }

  private async load() {
    try { this.data = JSON.parse(await readFile(this.file, "utf8")) as StoredAuth; } catch { /* first login */ }
  }
  private async save() {
    await mkdir(dirname(this.file), { recursive: true });
    await writeFile(this.file, JSON.stringify(this.data, null, 2), { mode: 0o600 });
  }
  private async startCallbackServer() {
    this.server = createServer((req, res) => {
      const callbackUrl = new URL(req.url ?? "/", this.redirect);
      const code = callbackUrl.searchParams.get("code");
      const error = callbackUrl.searchParams.get("error");
      this.callbackState = callbackUrl.searchParams.get("state") ?? undefined;
      res.end(error ? `Authorization failed: ${error}` : "Silpo authorization complete. You can return to your script.");
      if (code) this.resolveCallback?.(code);
    });
    await new Promise<void>(resolve => this.server!.listen(Number(new URL(this.redirect).port), "127.0.0.1", resolve));
  }
  private async stopCallbackServer() { await new Promise<void>(resolve => this.server?.close(() => resolve())); this.server = undefined; }
}

export class SilpoClient {
  private client?: MCPClient;
  private readonly authProvider?: SilpoLocalAuth | OAuthClientProvider;
  private readonly options: SilpoClientOptions;
  private readonly headers: Headers;
  private readonly fetch?: typeof globalThis.fetch;
  private connecting?: Promise<void>;

  constructor(options: SilpoClientOptions = {}) {
    this.options = options;
    const headers = new Headers(options.requestInit?.headers);
    if (options.accessToken) headers.set("Authorization", `Bearer ${options.accessToken}`);
    this.headers = headers;
    const authProvider = options.authProvider ?? (!options.accessToken ? new SilpoLocalAuth(options.authFile) : undefined);
    this.authProvider = authProvider;
    this.fetch = this.createFetch(options.requestInit);
    return new Proxy(this, {
      get: (target, property, receiver) => {
        if (typeof property === "string") {
          const toolName = `silpo_${property}`;
          if (toolName.startsWith("silpo_") && SILPO_TOOL_NAMES.has(toolName)) {
            return (args: SilpoToolArguments = {}) => target.callTypedTool(toolName, args);
          }
        }
        return Reflect.get(target, property, receiver);
      },
    });
  }

  async connect(): Promise<void> {
    if (this.client) return;
    this.connecting ??= this.open();
    try { await this.connecting; } finally { this.connecting = undefined; }
  }

  async listTools(): Promise<ListToolsResult> {
    await this.connect();
    return this.client!.listTools();
  }

  async callTool<T = CallToolResult>(name: string, args: SilpoToolArguments = {}): Promise<T> {
    await this.connect();
    return await this.client!.callTool({ name, arguments: args }) as T;
  }

  async callTypedTool<T>(name: string, args: SilpoToolArguments = {}): Promise<T> {
    const result = await this.callTool<CallToolResult & { structuredContent?: T }>(name, args);
    if ("isError" in result && result.isError) {
      const content = "content" in result && Array.isArray(result.content) ? result.content : [];
      throw new Error(content.map(item => {
        if (typeof item !== "object" || item === null) return String(item);
        if ("text" in item && typeof item.text === "string") return item.text;
        if ("type" in item && typeof item.type === "string") return item.type;
        return JSON.stringify(item);
      }).join("\n"));
    }
    if (result.structuredContent === undefined) throw new Error(`Tool ${name} returned no structuredContent`);
    return result.structuredContent;
  }

  async close(): Promise<void> {
    await this.client?.close();
    this.client = undefined;
  }

  private async open() {
    try {
      this.client = await this.createClient();
    } catch (error) {
      const provider = this.authProvider;
      if (!(provider instanceof SilpoLocalAuth) || !(error instanceof UnauthorizedError)) throw error;
      const authorizationCode = await provider.waitForAuthorization();
      await auth(provider, {
        serverUrl: this.options.url ?? SILPO_MCP_URL,
        authorizationCode,
        callbackState: provider.authorizationCallbackState,
        fetchFn: this.fetch,
      });
      this.client = await this.createClient();
    }
  }

  private createClient() {
    return createMCPClient({
      transport: {
        type: "http",
        url: new URL(this.options.url ?? SILPO_MCP_URL).toString(),
        headers: Object.fromEntries(this.headers.entries()),
        authProvider: this.authProvider,
        fetch: this.fetch,
      },
      clientName: this.options.clientName ?? "silpo-sdk",
      version: this.options.clientVersion ?? "0.1.0",
    });
  }

  private createFetch(requestInit?: RequestInit): typeof globalThis.fetch | undefined {
    if (!requestInit) return undefined;
    const { headers: _headers, ...defaults } = requestInit;
    return (input, init) => globalThis.fetch(input, { ...defaults, ...init });
  }
}


export function createSilpoClient(options?: SilpoClientOptions): SilpoClient {
  return new SilpoClient(options);
}

export * from "./generated-tools.ts";
