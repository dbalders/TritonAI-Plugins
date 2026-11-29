import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as NodeHttp from "node:http";
import { describe, expect, it, vi } from "vite-plus/test";

import type {
  IntegrationInvocationContext,
  IntegrationLifecycleContext,
  IntegrationSecretStore,
} from "./host-contract.ts";
import {
  MICROSOFT_GRAPH_SECRET_SUFFIX,
  MICROSOFT_GRAPH_TOOLS,
  MicrosoftGraphProvider,
} from "./MicrosoftGraphProvider.ts";

const TEST_CONFIGURATION = {
  clientId: "11111111-1111-4111-8111-111111111111",
  tenantId: "22222222-2222-4222-8222-222222222222",
} as const;

const value = (kind: string) => ["fixture", kind].join("-");
// Fixture access tokens are opaque, so no account can be verified from them.
const UNKNOWN_MAILBOX = { owner: "connected-account", address: null, displayName: null } as const;
const storedFixtureValue = value("refresh-stored");
const accessField = ["access", "token"].join("_");
const refreshField = ["refresh", "token"].join("_");
const storedRefreshField = ["refresh", "Token"].join("");

interface SecretOptions {
  readonly failGet?: boolean;
  readonly failSet?: boolean;
  readonly failSetAfterWrite?: boolean;
  readonly failRemove?: boolean;
}

interface ControlledSecretOptions {
  readonly failSetAfterWriteCall?: number;
  readonly beforeSetFailure?: () => void;
  readonly pauseGetCall?: number;
  readonly getPaused?: () => void;
  readonly getGate?: Promise<void>;
}

function memorySecrets(options: SecretOptions = {}) {
  const values = new Map<string, Uint8Array>();
  const calls: string[] = [];
  const service: IntegrationSecretStore = {
    get: (name) =>
      Effect.sync(() => {
        calls.push(`get:${name}`);
        if (options.failGet) throw new Error("fixture get failure");
        return Option.fromUndefinedOr(values.get(name));
      }),
    set: (name, bytes) =>
      Effect.sync(() => {
        calls.push(`set:${name}`);
        if (options.failSet) throw new Error("fixture set failure");
        values.set(name, Uint8Array.from(bytes));
        if (options.failSetAfterWrite) throw new Error("fixture uncertain set");
      }),
    remove: (name) =>
      Effect.sync(() => {
        calls.push(`remove:${name}`);
        if (options.failRemove) throw new Error("fixture remove failure");
        values.delete(name);
      }),
  };
  return { service, values, calls };
}

function controlledSecrets(options: ControlledSecretOptions = {}) {
  const values = new Map<string, Uint8Array>();
  let getCalls = 0;
  let setCalls = 0;
  const service: IntegrationSecretStore = {
    get: (name) =>
      Effect.promise(async () => {
        getCalls += 1;
        if (getCalls === options.pauseGetCall) {
          options.getPaused?.();
          await options.getGate;
        }
        return Option.fromUndefinedOr(values.get(name));
      }),
    set: (name, bytes) =>
      Effect.sync(() => {
        setCalls += 1;
        values.set(name, Uint8Array.from(bytes));
        if (setCalls === options.failSetAfterWriteCall) {
          options.beforeSetFailure?.();
          throw new Error("fixture uncertain set");
        }
      }),
    remove: (name) =>
      Effect.sync(() => {
        values.delete(name);
      }),
  };
  return { service, values };
}

function lifecycle(events: string[] = []): IntegrationLifecycleContext & {
  readonly beginCommit: ReturnType<typeof vi.fn>;
} {
  const controller = new AbortController();
  return {
    signal: controller.signal,
    beginCommit: vi.fn(async () => {
      events.push("beginCommit");
      return controller.signal;
    }),
  };
}

function invocation(events: string[] = []): IntegrationInvocationContext & {
  readonly beginCommit: ReturnType<typeof vi.fn>;
} {
  return { ...lifecycle(events), writeApproved: true };
}

function jsonResponse(body: unknown, status = 200, headers: HeadersInit = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function tokenBody(scopes: string, suffix = "one"): Record<string, unknown> {
  return {
    [accessField]: value(`access-${suffix}`),
    [refreshField]: value(`refresh-${suffix}`),
    expires_in: 3600,
    scope: scopes,
  };
}

interface CallbackReply {
  readonly status: number;
  readonly body: string;
  readonly headers: NodeHttp.IncomingHttpHeaders;
}

/** Sends a raw request to the sign-in listener, the way the browser follows Microsoft's redirect. */
function callback(
  redirectUri: string,
  query: Readonly<Record<string, string>> | string,
  options: { readonly host?: string; readonly method?: string; readonly address?: string } = {},
): Promise<CallbackReply> {
  const redirect = new URL(redirectUri);
  const search = typeof query === "string" ? query : `?${new URLSearchParams(query).toString()}`;
  return new Promise<CallbackReply>((resolve, reject) => {
    const request = NodeHttp.request(
      {
        host: options.address ?? "127.0.0.1",
        port: Number(redirect.port),
        path: `${redirect.pathname}${search}`,
        method: options.method ?? "GET",
        headers: { host: options.host ?? redirect.host },
        agent: false,
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () =>
          resolve({
            status: response.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
            headers: response.headers,
          }),
        );
      },
    );
    request.on("error", reject);
    request.end();
  });
}

/** Whether this host can listen on the IPv6 loopback at all, decided apart from the provider. */
function hasIpv6Loopback(): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const server = NodeHttp.createServer();
    server.once("error", () => resolve(false));
    server.listen({ host: "::1", port: 0 }, () => server.close(() => resolve(true)));
  });
}

function flowParameters(flow: { readonly authorizationUrl: string }) {
  const url = new URL(flow.authorizationUrl);
  return {
    url,
    redirectUri: url.searchParams.get("redirect_uri") ?? "",
    state: url.searchParams.get("state") ?? "",
  };
}

/** Completes Microsoft's side of sign-in: the browser lands on the loopback redirect with a code. */
async function approve(
  flow: { readonly authorizationUrl: string },
  code = value("authorization-code"),
): Promise<CallbackReply> {
  const { redirectUri, state } = flowParameters(flow);
  const reply = await callback(redirectUri, { code, state, session_state: "fixture-session" });
  expect(reply.status).toBe(200);
  return reply;
}

function storedCredential(scopes: ReadonlyArray<string> = ["Mail.Read"]) {
  return new TextEncoder().encode(
    JSON.stringify({
      version: 1,
      [storedRefreshField]: storedFixtureValue,
      grantedScopes: scopes,
      updatedAt: new Date(0).toISOString(),
    }),
  );
}

function provider(
  secrets: IntegrationSecretStore,
  fetchImplementation: typeof fetch,
  requestTimeoutMs?: number,
) {
  return new MicrosoftGraphProvider(
    secrets,
    TEST_CONFIGURATION,
    fetchImplementation,
    requestTimeoutMs,
  );
}

async function authorize(
  graph: MicrosoftGraphProvider,
  capabilities: ReadonlyArray<string> = ["mail.read"],
  context = lifecycle(),
) {
  const flow = await graph.connect(capabilities, context);
  await approve(flow);
  await graph.poll(flow.flowId, context);
  return flow;
}

describe("MicrosoftGraphProvider contract", () => {
  it("requires deployment-injected UUID identifiers and a bounded timeout", () => {
    const secrets = memorySecrets();
    expect(
      () =>
        new MicrosoftGraphProvider(secrets.service, {
          clientId: "not-configured",
          tenantId: TEST_CONFIGURATION.tenantId,
        }),
    ).toThrow(/valid Entra client ID/u);
    expect(
      () =>
        new MicrosoftGraphProvider(secrets.service, {
          clientId: TEST_CONFIGURATION.clientId,
          tenantId: "not-configured",
        }),
    ).toThrow(/valid Entra tenant ID/u);
    expect(() => provider(secrets.service, globalThis.fetch, 30_001)).toThrow(/bounded/u);
    expect(() => provider(secrets.service, globalThis.fetch, 1.5)).toThrow(/bounded/u);
  });

  it("publishes executable exact Effect schemas and truthful effect metadata", async () => {
    const expected = new Map([
      ["microsoft365.mail.search", { readOnly: true, destructive: false, idempotent: true }],
      ["microsoft365.mail.get", { readOnly: true, destructive: false, idempotent: true }],
      ["microsoft365.mail.folders.list", { readOnly: true, destructive: false, idempotent: true }],
      [
        "microsoft365.mail.folder.create",
        { readOnly: false, destructive: false, idempotent: false },
      ],
      ["microsoft365.mail.message.move", { readOnly: false, destructive: true, idempotent: false }],
      [
        "microsoft365.mail.attachments.list",
        { readOnly: true, destructive: false, idempotent: true },
      ],
      [
        "microsoft365.mail.attachment.get",
        { readOnly: true, destructive: false, idempotent: true },
      ],
      [
        "microsoft365.mail.draft.create",
        { readOnly: false, destructive: false, idempotent: false },
      ],
      ["microsoft365.mail.draft.reply", { readOnly: false, destructive: false, idempotent: false }],
      [
        "microsoft365.calendar.meeting-times",
        { readOnly: true, destructive: false, idempotent: true },
      ],
      ["microsoft365.calendar.events", { readOnly: true, destructive: false, idempotent: true }],
      ["microsoft365.calendar.event.get", { readOnly: true, destructive: false, idempotent: true }],
      [
        "microsoft365.calendar.event.attachments.list",
        { readOnly: true, destructive: false, idempotent: true },
      ],
      [
        "microsoft365.calendar.event.attachment.get",
        { readOnly: true, destructive: false, idempotent: true },
      ],
      [
        "microsoft365.calendar.event.create",
        { readOnly: false, destructive: false, idempotent: false },
      ],
      [
        "microsoft365.calendar.event.update",
        { readOnly: false, destructive: true, idempotent: false },
      ],
      ["microsoft365.chat.list", { readOnly: true, destructive: false, idempotent: true }],
      ["microsoft365.chat.messages", { readOnly: true, destructive: false, idempotent: true }],
      [
        "microsoft365.chat.message.send",
        { readOnly: false, destructive: false, idempotent: false },
      ],
      ["microsoft365.files.list", { readOnly: true, destructive: false, idempotent: true }],
      ["microsoft365.files.search", { readOnly: true, destructive: false, idempotent: true }],
      ["microsoft365.files.get", { readOnly: true, destructive: false, idempotent: true }],
      ["microsoft365.files.content.get", { readOnly: true, destructive: false, idempotent: true }],
      [
        "microsoft365.files.folder.create",
        { readOnly: false, destructive: false, idempotent: false },
      ],
      ["microsoft365.files.create", { readOnly: false, destructive: false, idempotent: false }],
      [
        "microsoft365.files.content.update",
        { readOnly: false, destructive: true, idempotent: false },
      ],
      ["microsoft365.files.rename", { readOnly: false, destructive: true, idempotent: false }],
    ]);
    expect(MICROSOFT_GRAPH_TOOLS.map(({ name }) => name).toSorted()).toEqual(
      [...expected.keys()].toSorted(),
    );
    for (const tool of MICROSOFT_GRAPH_TOOLS) {
      expect(tool).toMatchObject({ ...expected.get(tool.name), openWorld: true });
      expect(Schema.toJsonSchemaDocument(tool.input).schema).toMatchObject({ type: "object" });
    }
    const mail = MICROSOFT_GRAPH_TOOLS[0];
    await expect(
      Schema.decodeUnknownPromise(mail.input)(
        { query: "ok", extra: true },
        {
          onExcessProperty: "error",
        },
      ),
    ).rejects.toBeDefined();
  });

  it("maps every selected capability to only its fixed delegated scope", async () => {
    const secrets = memorySecrets();
    const graph = provider(secrets.service, vi.fn() as unknown as typeof fetch);

    const flow = await graph.connect(
      [
        "mail.read",
        "mail.draft.create",
        "mail.organize",
        "calendar.read",
        "calendar.write",
        "chat.read",
        "chat.write",
        "files.read",
        "files.write",
      ],
      lifecycle(),
    );
    const scope = flowParameters(flow).url.searchParams.get("scope") ?? "";
    for (const expected of [
      "Mail.Read",
      "Mail.ReadWrite",
      "Calendars.Read",
      "Calendars.ReadWrite",
      "Chat.Read",
      "Chat.ReadWrite",
      "Files.Read",
      "Files.ReadWrite",
    ]) {
      expect(scope.split(" ")).toContain(expected);
    }
    expect(scope).not.toContain("Mail.Send");
    expect(scope).not.toContain("ChatMessage.Send");
    expect(scope).not.toContain("Files.ReadWrite.All");
    expect(scope).not.toContain("Sites.");
    expect(scope).not.toContain(".default");
    await graph.close();
  });

  it("starts a browser sign-in at the fixed tenant with PKCE and a loopback redirect, without a device code", async () => {
    const secrets = memorySecrets();
    const fetchImplementation = vi.fn();
    const graph = provider(secrets.service, fetchImplementation as unknown as typeof fetch);

    const result = await graph.connect(["mail.read"], lifecycle());
    expect(result).toMatchObject({
      kind: "authorization_url",
      flowId: expect.any(String),
      intervalSeconds: 2,
    });
    expect(result).not.toHaveProperty("userCode");
    expect(fetchImplementation).not.toHaveBeenCalled();
    const { url, redirectUri, state } = flowParameters(result);
    expect(`${url.origin}${url.pathname}`).toBe(
      `https://login.microsoftonline.com/${TEST_CONFIGURATION.tenantId}/oauth2/v2.0/authorize`,
    );
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      client_id: TEST_CONFIGURATION.clientId,
      response_type: "code",
      response_mode: "query",
      scope: "offline_access Mail.Read",
      code_challenge_method: "S256",
      prompt: "select_account",
    });
    expect(url.searchParams.get("code_challenge")).toMatch(/^[A-Za-z0-9_-]{43}$/u);
    expect(state).toMatch(/^[A-Za-z0-9_-]{43}$/u);
    expect(redirectUri).toMatch(/^http:\/\/localhost:\d+\/callback$/u);
    expect(url.searchParams.has("client_secret")).toBe(false);
    expect(url.searchParams.has("login_hint")).toBe(false);
    expect(Date.parse(result.expiresAt) - Date.now()).toBeGreaterThan(9 * 60_000);
    await expect(graph.status()).resolves.toMatchObject({ state: "connecting" });
    await graph.close();
  });

  it("waits without calling Microsoft until the browser returns from sign-in", async () => {
    const secrets = memorySecrets();
    const fetchImplementation = vi.fn();
    const graph = provider(secrets.service, fetchImplementation as unknown as typeof fetch);
    const context = lifecycle();

    const flow = await graph.connect(["mail.read"], context);
    await expect(graph.poll(flow.flowId, context)).resolves.toEqual({
      state: "pending",
      retryAfterSeconds: 2,
      message: "Waiting for Microsoft sign-in.",
    });
    expect(fetchImplementation).not.toHaveBeenCalled();
    expect(context.beginCommit).not.toHaveBeenCalled();
    await graph.close();
  });

  it("redeems the returned code once, with its PKCE verifier and the same redirect", async () => {
    const secrets = memorySecrets();
    const calls: Array<{ readonly url: string; readonly init?: RequestInit }> = [];
    const fetchImplementation = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), init });
      return jsonResponse(tokenBody("offline_access Mail.Read"));
    }) as typeof fetch;
    const graph = provider(secrets.service, fetchImplementation);
    const context = lifecycle();

    const flow = await graph.connect(["mail.read"], context);
    const { url, redirectUri, state } = flowParameters(flow);
    const page = await approve(flow, value("code-once"));
    expect(page.body).toContain("Microsoft 365 sign-in received.");
    expect(page.headers["cache-control"]).toBe("no-store");
    expect(page.headers["content-security-policy"]).toContain("default-src 'none'");
    await expect(graph.poll(flow.flowId, context)).resolves.toMatchObject({ state: "connected" });

    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(
      `https://login.microsoftonline.com/${TEST_CONFIGURATION.tenantId}/oauth2/v2.0/token`,
    );
    expect(calls[0]?.init?.redirect).toBe("error");
    const form = new URLSearchParams(String(calls[0]?.init?.body));
    expect(Object.fromEntries(form)).toMatchObject({
      client_id: TEST_CONFIGURATION.clientId,
      grant_type: "authorization_code",
      code: value("code-once"),
      redirect_uri: redirectUri,
      scope: "offline_access Mail.Read",
    });
    expect(form.has("client_secret")).toBe(false);
    expect(form.has("device_code")).toBe(false);
    const verifier = form.get("code_verifier") ?? "";
    expect(verifier).toMatch(/^[A-Za-z0-9_-]{86}$/u);
    const challenge = (await import("node:crypto"))
      .createHash("sha256")
      .update(verifier, "ascii")
      .digest("base64url");
    expect(challenge).toBe(url.searchParams.get("code_challenge"));
    // The listener closes once sign-in finishes, so the code cannot be delivered again.
    await expect(callback(redirectUri, { code: value("code-replay"), state })).rejects.toThrow();
    await expect(graph.poll(flow.flowId, context)).rejects.toThrow(/not found/u);
  });

  it("accepts Microsoft's redirect on the IPv6 loopback when localhost resolves there", async () => {
    const secrets = memorySecrets();
    const fetchImplementation = (async () =>
      jsonResponse(tokenBody("offline_access Mail.Read"))) as typeof fetch;
    const graph = provider(secrets.service, fetchImplementation);
    const flow = await graph.connect(["mail.read"], lifecycle());
    const { redirectUri, state } = flowParameters(flow);
    if (!(await hasIpv6Loopback())) {
      // Only the IPv4 listener exists here, and localhost cannot resolve to ::1.
      await expect(
        callback(redirectUri, { code: value("code-v6"), state }, { address: "::1" }),
      ).rejects.toThrow();
      await graph.close();
      return;
    }
    const reply = await callback(
      redirectUri,
      { code: value("code-v6"), state },
      { address: "::1" },
    );
    expect(reply.status).toBe(200);
    await expect(graph.poll(flow.flowId, lifecycle())).resolves.toMatchObject({
      state: "connected",
    });
  });

  it("ignores redirects that are not Microsoft's answer to this sign-in", async () => {
    const secrets = memorySecrets();
    const fetchImplementation = vi.fn(async () =>
      jsonResponse(tokenBody("offline_access Mail.Read")),
    );
    const graph = provider(secrets.service, fetchImplementation as unknown as typeof fetch);
    const flow = await graph.connect(["mail.read"], lifecycle());
    const { redirectUri, state } = flowParameters(flow);
    const code = value("attacker-code");
    const port = new URL(redirectUri).port;

    for (const [query, options] of [
      [{ code, state: "not-the-state" }, {}],
      [{ code }, {}],
      [{ state }, {}],
      [{ code, state, error: "access_denied" }, {}],
      [`?code=${code}&code=${code}&state=${state}`, {}],
      [`?code=${code}&state=${state}&state=${state}`, {}],
      [{ code: "", state }, {}],
      [{ code, state }, { method: "POST" }],
      [{ code, state }, { host: `evil.example:${port}` }],
      [{ code, state }, { host: `127.0.0.1:${port}` }],
    ] as const) {
      const reply = await callback(redirectUri, query, options);
      expect(reply.status).toBe(400);
      expect(reply.body).toContain("not valid");
    }
    const wrongPath = new URL(redirectUri);
    wrongPath.pathname = "/other";
    await expect(callback(wrongPath.toString(), { code, state })).resolves.toMatchObject({
      status: 400,
    });

    await expect(graph.poll(flow.flowId, lifecycle())).resolves.toMatchObject({
      state: "pending",
    });
    expect(fetchImplementation).not.toHaveBeenCalled();
    await approve(flow);
    await expect(graph.poll(flow.flowId, lifecycle())).resolves.toMatchObject({
      state: "connected",
    });
  });

  it("reports a sign-in the user cancelled at Microsoft and stops listening", async () => {
    for (const [error, message] of [
      ["access_denied", "Microsoft sign-in was cancelled."],
      ["invalid_request", "Microsoft sign-in did not complete. Start again."],
    ] as const) {
      const secrets = memorySecrets();
      const fetchImplementation = vi.fn();
      const graph = provider(secrets.service, fetchImplementation as unknown as typeof fetch);
      const flow = await graph.connect(["mail.read"], lifecycle());
      const { redirectUri, state } = flowParameters(flow);

      const page = await callback(redirectUri, {
        error,
        error_description: `do not expose ${value("hostile")}`,
        state,
      });
      expect(page.status).toBe(200);
      expect(page.body).toContain("Microsoft 365 sign-in was not completed.");
      expect(page.body).not.toContain(value("hostile"));
      const result = await graph.poll(flow.flowId, lifecycle());
      expect(result).toEqual({ state: "failed", retryAfterSeconds: null, message });
      expect(JSON.stringify(result)).not.toContain(value("hostile"));
      expect(fetchImplementation).not.toHaveBeenCalled();
      await expect(callback(redirectUri, { code: value("late"), state })).rejects.toThrow();
      await expect(graph.status()).resolves.toMatchObject({ state: "not_connected" });
    }
  });

  it("expires an unanswered sign-in and closes its listener", async () => {
    const secrets = memorySecrets();
    const graph = provider(secrets.service, vi.fn() as unknown as typeof fetch);
    const flow = await graph.connect(["mail.read"], lifecycle());
    const { redirectUri, state } = flowParameters(flow);
    const realNow = Date.now;
    const later = Date.parse(flow.expiresAt) + 1;
    Date.now = () => later;
    try {
      await expect(graph.poll(flow.flowId, lifecycle())).resolves.toEqual({
        state: "expired",
        retryAfterSeconds: null,
        message: "Sign-in expired. Start again.",
      });
    } finally {
      Date.now = realNow;
    }
    await expect(callback(redirectUri, { code: value("late"), state })).rejects.toThrow();
    await expect(graph.status()).resolves.toMatchObject({ state: "not_connected" });
  });

  it("closes a pending sign-in's listener on disconnect and on close", async () => {
    for (const end of ["disconnect", "close"] as const) {
      const secrets = memorySecrets();
      const graph = provider(secrets.service, vi.fn() as unknown as typeof fetch);
      const flow = await graph.connect(["mail.read"], lifecycle());
      const { redirectUri, state } = flowParameters(flow);
      if (end === "disconnect") await graph.disconnect(lifecycle());
      else await graph.close();
      await expect(callback(redirectUri, { code: value("late"), state })).rejects.toThrow();
      if (end === "disconnect") {
        await expect(graph.poll(flow.flowId, lifecycle())).rejects.toThrow(/not found/u);
      }
    }
  });

  it("shows the account picker without an account hint when adding abilities", async () => {
    const secrets = memorySecrets();
    secrets.values.set(
      MICROSOFT_GRAPH_SECRET_SUFFIX,
      new TextEncoder().encode(
        JSON.stringify({
          version: 3,
          [storedRefreshField]: storedFixtureValue,
          grantedScopes: ["Mail.Read"],
          grantedCapabilities: ["mail.read"],
          updatedAt: new Date(0).toISOString(),
          account: {
            tenantId: TEST_CONFIGURATION.tenantId,
            objectId: "33333333-3333-4333-8333-333333333333",
            address: "person@example.edu",
            displayName: "Person",
          },
        }),
      ),
    );
    const graph = provider(secrets.service, vi.fn() as unknown as typeof fetch);
    const flow = await graph.connect(["calendar.read"], lifecycle());
    const { url } = flowParameters(flow);
    // Entra rejects prompt=select_account together with an account hint.
    expect(url.searchParams.has("login_hint")).toBe(false);
    expect(url.searchParams.get("prompt")).toBe("select_account");
    expect(url.searchParams.get("scope")).toBe("offline_access Calendars.Read Mail.Read");
    await graph.close();
  });

  it("rejects undeclared capabilities, duplicate capabilities, and connection submissions", async () => {
    const secrets = memorySecrets();
    const graph = provider(secrets.service, vi.fn() as unknown as typeof fetch);
    await expect(graph.connect(["mail.write"], lifecycle())).rejects.toThrow(/Unsupported/u);
    await expect(graph.connect(["constructor"], lifecycle())).rejects.toThrow(/Unsupported/u);
    await expect(graph.connect(["__proto__"], lifecycle())).rejects.toThrow(/Unsupported/u);
    await expect(graph.connect(["mail.read", "mail.read"], lifecycle())).rejects.toThrow(
      /Unsupported/u,
    );
    await expect(
      graph.connect(["mail.read"], lifecycle(), { flowId: "x", value: "x" }),
    ).rejects.toThrow(/rejects submissions/u);
  });

  it("admits token redemption before credential commit and stores only the package-local refresh credential", async () => {
    const secrets = memorySecrets();
    const events: string[] = [];
    const fetchImplementation = (async () => {
      events.push("token");
      return jsonResponse(tokenBody("offline_access Mail.Read"));
    }) as typeof fetch;
    const graph = provider(secrets.service, fetchImplementation);
    const context = lifecycle(events);

    const flow = await graph.connect(["mail.read"], context);
    await approve(flow);
    await graph.poll(flow.flowId, context);

    expect(events).toEqual(["beginCommit", "token"]);
    expect(context.beginCommit).toHaveBeenCalledOnce();
    expect([...secrets.values.keys()]).toEqual([MICROSOFT_GRAPH_SECRET_SUFFIX]);
    const persisted = new TextDecoder().decode(secrets.values.get(MICROSOFT_GRAPH_SECRET_SUFFIX));
    expect(persisted).toContain(value("refresh-one"));
    expect(persisted).not.toContain(value("access-one"));
    expect(persisted).not.toContain(value("authorization-code"));
    expect(await graph.status()).toMatchObject({
      state: "connected",
      grantedCapabilities: ["mail.read"],
    });
  });

  it("accepts additive previously-consented scopes without broadening Graph access", async () => {
    const secrets = memorySecrets();
    const fetchImplementation = (async () =>
      jsonResponse(
        tokenBody(
          "Calendars.Read Calendars.ReadWrite Chat.Read Chat.ReadWrite Contacts.Read " +
            "Contacts.ReadWrite email Files.Read Files.ReadWrite Mail.Read Mail.ReadWrite " +
            "Mail.Send offline_access Presence.Read Tasks.Read Tasks.ReadWrite User.Read " +
            "User.ReadBasic.All profile openid",
        ),
      )) as typeof fetch;
    const graph = provider(secrets.service, fetchImplementation);

    const flow = await graph.connect(["mail.read", "calendar.read"], lifecycle());
    await approve(flow);
    await expect(graph.poll(flow.flowId, lifecycle())).resolves.toMatchObject({
      state: "connected",
    });
    await expect(graph.status()).resolves.toMatchObject({
      state: "connected",
      grantedCapabilities: ["calendar.read", "mail.read"],
    });
    const persisted = new TextDecoder().decode(secrets.values.get(MICROSOFT_GRAPH_SECRET_SUFFIX));
    expect(persisted).not.toContain("openid");
    expect(persisted).not.toContain("profile");
    expect(persisted).not.toContain("email");
    expect(persisted).not.toContain("Mail.ReadWrite");
    expect(persisted).not.toContain("Calendars.ReadWrite");
  });

  it("keeps draft creation and mail organization separate despite their shared OAuth scope", async () => {
    for (const [selected, unavailableTool, unavailableInput] of [
      [
        "mail.draft.create",
        "microsoft365.mail.message.move",
        { messageId: "message-1", destinationFolderId: "archive" },
      ],
      [
        "mail.organize",
        "microsoft365.mail.draft.create",
        { to: ["person@example.edu"], subject: "Review", body: "Please review." },
      ],
      [
        "mail.organize",
        "microsoft365.mail.draft.reply",
        { messageId: "message-1", body: "Thanks" },
      ],
    ] as const) {
      const secrets = memorySecrets();
      const fetchImplementation = (async (input: RequestInfo | URL) =>
        jsonResponse(tokenBody("offline_access Mail.ReadWrite", selected))) as typeof fetch;
      const graph = provider(secrets.service, fetchImplementation);

      await authorize(graph, [selected]);
      await expect(graph.status()).resolves.toMatchObject({
        state: "connected",
        grantedCapabilities: [selected],
      });
      await expect(graph.invoke(unavailableTool, unavailableInput, invocation())).rejects.toThrow(
        /not granted/u,
      );
    }
  });

  it("migrates legacy Mail.ReadWrite credentials as draft-only authority", async () => {
    const secrets = memorySecrets();
    secrets.values.set(MICROSOFT_GRAPH_SECRET_SUFFIX, storedCredential(["Mail.ReadWrite"]));
    const graph = provider(secrets.service, vi.fn() as unknown as typeof fetch);

    await expect(graph.status()).resolves.toMatchObject({
      state: "connected",
      grantedCapabilities: ["mail.draft.create"],
    });
  });

  it("fails closed on unexpected or missing OAuth scopes", async () => {
    for (const scopes of ["offline_access Calendars.Read", "offline_access Mail.Read Mail.Read"]) {
      const secrets = memorySecrets();
      const fetchImplementation = (async (input: RequestInfo | URL) =>
        jsonResponse(tokenBody(scopes))) as typeof fetch;
      const graph = provider(secrets.service, fetchImplementation);
      const flow = await graph.connect(["mail.read"], lifecycle());
      await approve(flow);
      await expect(graph.poll(flow.flowId, lifecycle())).rejects.toThrow(/scope/u);
      expect(await graph.status()).toMatchObject({ state: "error", grantedCapabilities: [] });
    }
  });

  it("accepts omitted OAuth scope only as the exactly requested unchanged set", async () => {
    const secrets = memorySecrets();
    const fetchImplementation = (async (input: RequestInfo | URL) => {
      const body = tokenBody("offline_access Mail.Read");
      delete body.scope;
      return jsonResponse(body);
    }) as typeof fetch;
    const graph = provider(secrets.service, fetchImplementation);
    await authorize(graph);
    expect(await graph.status()).toMatchObject({
      state: "connected",
      grantedCapabilities: ["mail.read"],
    });
  });

  it("sanitizes hostile OAuth errors instead of surfacing remote descriptions", async () => {
    const secrets = memorySecrets();
    const fetchImplementation = (async () =>
      jsonResponse(
        {
          error: "invalid_grant",
          error_description: `do not expose ${value("refresh-hostile")}`,
        },
        400,
      )) as typeof fetch;
    const graph = provider(secrets.service, fetchImplementation);
    const flow = await graph.connect(["mail.read"], lifecycle());
    await approve(flow);
    const result = await graph.poll(flow.flowId, lifecycle());
    expect(result).toEqual({
      state: "failed",
      retryAfterSeconds: null,
      message: "Microsoft sign-in failed. Start again.",
    });
    expect(JSON.stringify(result)).not.toContain(value("refresh-hostile"));
    await expect(graph.status()).resolves.toMatchObject({ state: "not_connected" });
  });

  it("prevents concurrent code replay and supersedes older flows", async () => {
    const secrets = memorySecrets();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let tokenCalls = 0;
    const fetchImplementation = (async () => {
      tokenCalls += 1;
      await gate;
      return jsonResponse(tokenBody("offline_access Calendars.Read"));
    }) as typeof fetch;
    const graph = provider(secrets.service, fetchImplementation);
    const older = await graph.connect(["mail.read"], lifecycle());
    const newer = await graph.connect(["calendar.read"], lifecycle());
    await expect(graph.poll(older.flowId, lifecycle())).rejects.toThrow(/not found/u);
    const olderRedirect = flowParameters(older);
    await expect(
      callback(olderRedirect.redirectUri, { code: value("old"), state: olderRedirect.state }),
    ).rejects.toThrow();
    await approve(newer);
    const first = graph.poll(newer.flowId, lifecycle());
    await expect(graph.poll(newer.flowId, lifecycle())).rejects.toThrow(/already/u);
    release();
    await expect(first).resolves.toMatchObject({ state: "connected" });
    expect(tokenCalls).toBe(1);
  });

  it("keeps the newest concurrent connect attempt when they finish out of order", async () => {
    let markOlderPaused!: () => void;
    const olderPaused = new Promise<void>((resolve) => {
      markOlderPaused = resolve;
    });
    let releaseOlder!: () => void;
    const olderGate = new Promise<void>((resolve) => {
      releaseOlder = resolve;
    });
    const secrets = controlledSecrets({
      pauseGetCall: 1,
      getPaused: markOlderPaused,
      getGate: olderGate,
    });
    const graph = provider(secrets.service, vi.fn() as unknown as typeof fetch);
    const older = graph.connect(["mail.read"], lifecycle());
    await olderPaused;
    const newestFlow = await graph.connect(["calendar.read"], lifecycle());
    releaseOlder();
    await expect(older).rejects.toThrow(/superseded/u);
    expect(newestFlow.kind).toBe("authorization_url");
    await expect(graph.poll(newestFlow.flowId, lifecycle())).resolves.toMatchObject({
      state: "pending",
    });
    await graph.close();
  });

  it("does not poison a replacement flow when a superseded poll is refused", async () => {
    const secrets = memorySecrets();
    let releaseOlderPoll!: () => void;
    let markOlderPollStarted!: () => void;
    const olderPollStarted = new Promise<void>((resolve) => {
      markOlderPollStarted = resolve;
    });
    const olderPollGate = new Promise<void>((resolve) => {
      releaseOlderPoll = resolve;
    });
    const fetchImplementation = (async () => {
      markOlderPollStarted();
      await olderPollGate;
      return jsonResponse({ error: "invalid_grant" }, 400);
    }) as typeof fetch;
    const graph = provider(secrets.service, fetchImplementation);
    const older = await graph.connect(["mail.read"], lifecycle());
    await approve(older);
    const olderPoll = graph.poll(older.flowId, lifecycle());
    await olderPollStarted;
    const newer = await graph.connect(["calendar.read"], lifecycle());
    releaseOlderPoll();
    await expect(olderPoll).rejects.toThrow(/superseded/u);
    expect(await graph.status()).toMatchObject({ state: "connecting", grantedCapabilities: [] });
    await expect(graph.poll(newer.flowId, lifecycle())).resolves.toMatchObject({
      state: "pending",
    });
    await graph.close();
  });

  it("lets a replacement sign-in finish when a replaced poll's code is redeemed late", async () => {
    const secrets = memorySecrets();
    let release!: () => void;
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let tokenCalls = 0;
    const fetchImplementation = (async () => {
      tokenCalls += 1;
      if (tokenCalls === 1) {
        markStarted();
        await gate;
        return jsonResponse(tokenBody("offline_access Mail.Read", "replaced"));
      }
      return jsonResponse(tokenBody("offline_access Calendars.Read", "replacement"));
    }) as typeof fetch;
    const graph = provider(secrets.service, fetchImplementation);
    const older = await graph.connect(["mail.read"], lifecycle());
    await approve(older);
    const olderPoll = graph.poll(older.flowId, lifecycle());
    await started;
    const newer = await graph.connect(["calendar.read"], lifecycle());
    release();
    await expect(olderPoll).rejects.toThrow(/superseded/u);
    expect(secrets.values.has(MICROSOFT_GRAPH_SECRET_SUFFIX)).toBe(false);
    await expect(graph.status()).resolves.toMatchObject({ state: "connecting" });
    await approve(newer);
    await expect(graph.poll(newer.flowId, lifecycle())).resolves.toMatchObject({
      state: "connected",
    });
    await expect(graph.status()).resolves.toMatchObject({
      state: "connected",
      grantedCapabilities: ["calendar.read"],
    });
  });

  it("does not redeem a code once a newer Connect replaced its flow during admission", async () => {
    const secrets = memorySecrets();
    const fetchImplementation = vi.fn(async () =>
      jsonResponse(tokenBody("offline_access Mail.Read")),
    );
    const graph = provider(secrets.service, fetchImplementation as unknown as typeof fetch);
    const older = await graph.connect(["mail.read"], lifecycle());
    await approve(older);
    let admit!: () => void;
    const admission = new Promise<void>((resolve) => {
      admit = resolve;
    });
    const controller = new AbortController();
    const olderPoll = graph.poll(older.flowId, {
      signal: controller.signal,
      beginCommit: async () => {
        await admission;
        return controller.signal;
      },
    });
    const newer = await graph.connect(["calendar.read"], lifecycle());
    admit();
    await expect(olderPoll).rejects.toThrow(/superseded/u);
    expect(fetchImplementation).not.toHaveBeenCalled();
    await expect(graph.poll(newer.flowId, lifecycle())).resolves.toMatchObject({
      state: "pending",
    });
    await graph.close();
  });

  it("still reports expiry after the expiry timer ended the sign-in", async () => {
    const secrets = memorySecrets();
    const graph = provider(secrets.service, vi.fn() as unknown as typeof fetch);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const flow = await graph.connect(["mail.read"], lifecycle());
      const { redirectUri, state } = flowParameters(flow);
      await vi.advanceTimersByTimeAsync(10 * 60_000 + 1);
      vi.useRealTimers();
      await expect(callback(redirectUri, { code: value("late"), state })).rejects.toThrow();
      await expect(graph.poll(flow.flowId, lifecycle())).resolves.toEqual({
        state: "expired",
        retryAfterSeconds: null,
        message: "Sign-in expired. Start again.",
      });
      await expect(graph.poll(flow.flowId, lifecycle())).rejects.toThrow(/not found/u);
    } finally {
      vi.useRealTimers();
      await graph.close();
    }
  });

  it("rejects a connect snapshot made stale by an overlapping credential commit", async () => {
    let markReplacementPaused!: () => void;
    const replacementPaused = new Promise<void>((resolve) => {
      markReplacementPaused = resolve;
    });
    let releaseReplacement!: () => void;
    const replacementGate = new Promise<void>((resolve) => {
      releaseReplacement = resolve;
    });
    const secrets = controlledSecrets({
      pauseGetCall: 2,
      getPaused: markReplacementPaused,
      getGate: replacementGate,
    });
    const fetchImplementation = (async () =>
      jsonResponse(tokenBody("offline_access Mail.Read"))) as typeof fetch;
    const graph = provider(secrets.service, fetchImplementation);
    const mailFlow = await graph.connect(["mail.read"], lifecycle());
    await approve(mailFlow);
    const calendarConnect = graph.connect(["calendar.read"], lifecycle());
    await replacementPaused;
    await graph.poll(mailFlow.flowId, lifecycle());
    releaseReplacement();
    await expect(calendarConnect).rejects.toThrow(/credential changed|superseded/u);
    expect(await graph.status()).toMatchObject({
      state: "connected",
      grantedCapabilities: ["mail.read"],
    });
  });

  it("rotates refresh credentials only through an admitted lifecycle operation", async () => {
    const secrets = memorySecrets();
    secrets.values.set(MICROSOFT_GRAPH_SECRET_SUFFIX, storedCredential());
    const events: string[] = [];
    const fetchImplementation = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      events.push("token");
      expect(String(init?.body)).toContain(storedFixtureValue);
      expect(init?.redirect).toBe("error");
      return jsonResponse(tokenBody("offline_access Mail.Read", "rotated"));
    }) as typeof fetch;
    const graph = provider(secrets.service, fetchImplementation);
    const context = lifecycle(events);

    expect(await graph.status()).toMatchObject({
      state: "connected",
      grantedCapabilities: ["mail.read"],
    });
    await graph.prepare(context);
    await graph.prepare(context);
    const persisted = new TextDecoder().decode(secrets.values.get(MICROSOFT_GRAPH_SECRET_SUFFIX));
    expect(events).toEqual(["token", "beginCommit"]);
    expect(persisted).toContain(value("refresh-rotated"));
    expect(persisted).not.toContain(value("access-rotated"));
  });

  it.each([
    ["a network failure", () => Promise.reject(new TypeError("fetch failed"))],
    [
      "a server error",
      () => Promise.resolve(jsonResponse({ error: "temporarily_unavailable" }, 503)),
    ],
    [
      "a non-JSON gateway error",
      () =>
        Promise.resolve(
          new Response("bad gateway", { status: 502, headers: { "content-type": "text/html" } }),
        ),
    ],
  ] as const)("keeps the connection after a refresh fails with %s", async (_label, failure) => {
    const secrets = memorySecrets();
    secrets.values.set(MICROSOFT_GRAPH_SECRET_SUFFIX, storedCredential());
    const stored = secrets.values.get(MICROSOFT_GRAPH_SECRET_SUFFIX);
    let tokenCalls = 0;
    const fetchImplementation = (async (input: RequestInfo | URL) => {
      if (String(input).endsWith("/token")) {
        tokenCalls += 1;
        return tokenCalls === 1 ? failure() : jsonResponse(tokenBody("offline_access Mail.Read"));
      }
      return jsonResponse({ value: [] });
    }) as typeof fetch;
    const graph = provider(secrets.service, fetchImplementation);
    const events: string[] = [];

    await expect(graph.prepare(lifecycle(events))).rejects.toThrow();
    // Harness faults a provider whose admitted operation rejects, so a failed request must
    // never have asked for commit admission.
    expect(events).toEqual([]);
    expect(secrets.values.get(MICROSOFT_GRAPH_SECRET_SUFFIX)).toEqual(stored);
    await expect(graph.status()).resolves.toMatchObject({ state: "connected" });

    await graph.prepare(lifecycle());
    await expect(graph.invoke("microsoft365.mail.search", {})).resolves.toEqual({
      mailbox: UNKNOWN_MAILBOX,
      messages: [],
      hasMore: false,
    });
  });

  it("keeps using a refreshed token when saving the rotated credential fails", async () => {
    const secrets = memorySecrets({ failSet: true });
    secrets.values.set(MICROSOFT_GRAPH_SECRET_SUFFIX, storedCredential());
    const fetchImplementation = (async (input: RequestInfo | URL) =>
      String(input).endsWith("/token")
        ? jsonResponse(tokenBody("offline_access Mail.Read", "rotated"))
        : jsonResponse({ value: [] })) as typeof fetch;
    const graph = provider(secrets.service, fetchImplementation);

    await graph.prepare(lifecycle());
    await expect(graph.status()).resolves.toMatchObject({
      state: "connected",
      message: expect.stringMatching(/could not be saved/u),
    });
    await expect(graph.invoke("microsoft365.mail.search", {})).resolves.toEqual({
      mailbox: UNKNOWN_MAILBOX,
      messages: [],
      hasMore: false,
    });
  });

  it("reports an expired sign-in when Microsoft answers invalid_grant until reconnect", async () => {
    const secrets = memorySecrets();
    secrets.values.set(MICROSOFT_GRAPH_SECRET_SUFFIX, storedCredential());
    const fetchImplementation = (async () =>
      jsonResponse({ error: "invalid_grant" }, 400)) as unknown as typeof fetch;
    const graph = provider(secrets.service, fetchImplementation);
    const events: string[] = [];

    await expect(graph.prepare(lifecycle(events))).rejects.toThrow(/sign-in expired/u);
    expect(events).toEqual([]);
    await expect(graph.status()).resolves.toMatchObject({
      state: "error",
      grantedCapabilities: [],
      message: expect.stringMatching(/sign-in expired/u),
    });

    await graph.disconnect(lifecycle());
    await expect(graph.status()).resolves.toMatchObject({ state: "not_connected" });
  });

  it("keeps the connection when conditional access requires interaction", async () => {
    const secrets = memorySecrets();
    secrets.values.set(MICROSOFT_GRAPH_SECRET_SUFFIX, storedCredential());
    let tokenCalls = 0;
    const fetchImplementation = (async (input: RequestInfo | URL) => {
      if (String(input).endsWith("/token")) {
        tokenCalls += 1;
        return tokenCalls === 1
          ? jsonResponse({ error: "interaction_required" }, 400)
          : jsonResponse(tokenBody("offline_access Mail.Read"));
      }
      return jsonResponse({ value: [] });
    }) as typeof fetch;
    const graph = provider(secrets.service, fetchImplementation);
    const events: string[] = [];

    await expect(graph.prepare(lifecycle(events))).rejects.toThrow(/access condition/u);
    expect(events).toEqual([]);
    await expect(graph.status()).resolves.toMatchObject({ state: "connected" });
    await graph.prepare(lifecycle());
    await expect(graph.invoke("microsoft365.mail.search", {})).resolves.toEqual({
      mailbox: UNKNOWN_MAILBOX,
      messages: [],
      hasMore: false,
    });
  });

  it("preserves an incremental-consent flow during routine token refresh", async () => {
    const secrets = memorySecrets();
    secrets.values.set(MICROSOFT_GRAPH_SECRET_SUFFIX, storedCredential());
    let tokenCalls = 0;
    const fetchImplementation = (async (input: RequestInfo | URL) => {
      tokenCalls += 1;
      return tokenCalls === 1
        ? jsonResponse(tokenBody("offline_access Mail.Read", "refreshed"))
        : jsonResponse(tokenBody("offline_access Calendars.Read Mail.Read", "consented"));
    }) as typeof fetch;
    const graph = provider(secrets.service, fetchImplementation);

    const flow = await graph.connect(["calendar.read"], lifecycle());
    await approve(flow);
    await graph.prepare(lifecycle());
    await expect(graph.poll(flow.flowId, lifecycle())).resolves.toMatchObject({
      state: "connected",
    });
    expect(await graph.status()).toMatchObject({
      state: "connected",
      grantedCapabilities: ["calendar.read", "mail.read"],
    });
  });

  it("does not refresh or mutate credentials from ordinary tool invocation", async () => {
    const secrets = memorySecrets();
    secrets.values.set(MICROSOFT_GRAPH_SECRET_SUFFIX, storedCredential());
    const fetchImplementation = vi.fn() as unknown as typeof fetch;
    const graph = provider(secrets.service, fetchImplementation);
    await expect(graph.invoke("microsoft365.mail.search", {})).rejects.toThrow(/safe refresh/u);
    expect(fetchImplementation).not.toHaveBeenCalled();
    expect(secrets.calls.filter((call) => call.startsWith("set:"))).toEqual([]);
  });

  it("fails status closed after an uncertain successful-write failure", async () => {
    const secrets = memorySecrets({ failSetAfterWrite: true });
    const fetchImplementation = (async (input: RequestInfo | URL) =>
      jsonResponse(tokenBody("offline_access Mail.Read"))) as typeof fetch;
    const graph = provider(secrets.service, fetchImplementation);
    const flow = await graph.connect(["mail.read"], lifecycle());
    await approve(flow);
    await expect(graph.poll(flow.flowId, lifecycle())).rejects.toThrow(/uncertain set/u);
    expect(await graph.status()).toMatchObject({ state: "error", grantedCapabilities: [] });
  });

  it("fails an in-flight status check closed when credential uncertainty arises", async () => {
    let releaseStatusRead!: () => void;
    let markStatusReadPaused!: () => void;
    const statusReadPaused = new Promise<void>((resolve) => {
      markStatusReadPaused = resolve;
    });
    const statusReadGate = new Promise<void>((resolve) => {
      releaseStatusRead = resolve;
    });
    const secrets = controlledSecrets({
      failSetAfterWriteCall: 2,
      pauseGetCall: 3,
      getPaused: markStatusReadPaused,
      getGate: statusReadGate,
    });
    let tokenCalls = 0;
    const fetchImplementation = (async (input: RequestInfo | URL) => {
      tokenCalls += 1;
      return jsonResponse(
        tokenBody(
          tokenCalls === 1 ? "offline_access Mail.Read" : "offline_access Calendars.Read Mail.Read",
        ),
      );
    }) as typeof fetch;
    const graph = provider(secrets.service, fetchImplementation);
    await authorize(graph);
    const incremental = await graph.connect(["calendar.read"], lifecycle());
    await approve(incremental);
    const status = graph.status();
    await statusReadPaused;
    await expect(graph.poll(incremental.flowId, lifecycle())).rejects.toThrow(/uncertain set/u);
    releaseStatusRead();
    await expect(status).resolves.toMatchObject({ state: "error", grantedCapabilities: [] });
  });

  it("fails an in-flight status snapshot closed after disconnect commits", async () => {
    let releaseStatusRead!: () => void;
    let markStatusReadPaused!: () => void;
    const statusReadPaused = new Promise<void>((resolve) => {
      markStatusReadPaused = resolve;
    });
    const statusReadGate = new Promise<void>((resolve) => {
      releaseStatusRead = resolve;
    });
    const secrets = controlledSecrets({
      pauseGetCall: 1,
      getPaused: markStatusReadPaused,
      getGate: statusReadGate,
    });
    secrets.values.set(MICROSOFT_GRAPH_SECRET_SUFFIX, storedCredential());
    const graph = provider(secrets.service, vi.fn() as unknown as typeof fetch);

    const status = graph.status();
    await statusReadPaused;
    await graph.disconnect(lifecycle());
    releaseStatusRead();

    await expect(status).resolves.toMatchObject({
      state: "error",
      grantedCapabilities: [],
    });
  });

  it("rejects a sign-in start when another admitted flow makes credentials uncertain", async () => {
    let releaseReplacement!: () => void;
    let markReplacementStarted!: () => void;
    const replacementStarted = new Promise<void>((resolve) => {
      markReplacementStarted = resolve;
    });
    const replacementGate = new Promise<void>((resolve) => {
      releaseReplacement = resolve;
    });
    // Reads: the first sign-in, the incremental one, then the replacement, which waits.
    const secrets = controlledSecrets({
      failSetAfterWriteCall: 2,
      pauseGetCall: 3,
      getPaused: markReplacementStarted,
      getGate: replacementGate,
    });
    let tokenCalls = 0;
    const fetchImplementation = (async () => {
      tokenCalls += 1;
      return jsonResponse(
        tokenBody(
          tokenCalls === 1 ? "offline_access Mail.Read" : "offline_access Calendars.Read Mail.Read",
        ),
      );
    }) as typeof fetch;
    const graph = provider(secrets.service, fetchImplementation);
    await authorize(graph);
    const incremental = await graph.connect(["calendar.read"], lifecycle());
    await approve(incremental);
    const replacement = graph.connect(["calendar.read"], lifecycle());
    await replacementStarted;
    await expect(graph.poll(incremental.flowId, lifecycle())).rejects.toThrow(/uncertain set/u);
    releaseReplacement();
    await expect(replacement).rejects.toThrow(/superseded/u);
  });

  it("rejects a queued poll commit after a revoked refresh makes credentials uncertain", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const refreshCommit = new AbortController();
    const secrets = controlledSecrets({
      failSetAfterWriteCall: 2,
      beforeSetFailure: () => refreshCommit.abort(),
    });
    let tokenCalls = 0;
    let releaseRefresh!: () => void;
    let markRefreshStarted!: () => void;
    let markPollTokenReturned!: () => void;
    const refreshStarted = new Promise<void>((resolve) => {
      markRefreshStarted = resolve;
    });
    const refreshGate = new Promise<void>((resolve) => {
      releaseRefresh = resolve;
    });
    const pollTokenReturned = new Promise<void>((resolve) => {
      markPollTokenReturned = resolve;
    });
    const fetchImplementation = (async (input: RequestInfo | URL) => {
      tokenCalls += 1;
      if (tokenCalls === 2) {
        markRefreshStarted();
        await refreshGate;
        return jsonResponse(tokenBody("offline_access Mail.Read", "refreshed"));
      }
      if (tokenCalls === 3) {
        markPollTokenReturned();
        return jsonResponse(tokenBody("offline_access Calendars.Read Mail.Read", "consented"));
      }
      return jsonResponse(tokenBody("offline_access Mail.Read"));
    }) as typeof fetch;
    const graph = provider(secrets.service, fetchImplementation);
    try {
      await authorize(graph);
      vi.advanceTimersByTime(3_600_000);
      const incremental = await graph.connect(["calendar.read"], lifecycle());
      await approve(incremental);

      const preparing = graph.prepare({
        signal: new AbortController().signal,
        beginCommit: async () => refreshCommit.signal,
      });
      await refreshStarted;
      const polling = graph.poll(incremental.flowId, lifecycle());
      await pollTokenReturned;
      releaseRefresh();

      await expect(preparing).rejects.toThrow(/uncertain set/u);
      await expect(polling).rejects.toThrow(/superseded/u);
      await expect(graph.status()).resolves.toMatchObject({
        state: "error",
        grantedCapabilities: [],
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("leaves malformed stored credentials untouched and status observational", async () => {
    const secrets = memorySecrets();
    const malformed = new TextEncoder().encode('{"version":1,"unexpected":true}');
    secrets.values.set(MICROSOFT_GRAPH_SECRET_SUFFIX, malformed);
    const graph = provider(secrets.service, vi.fn() as unknown as typeof fetch);
    expect(await graph.status()).toMatchObject({ state: "error", grantedCapabilities: [] });
    expect(secrets.values.get(MICROSOFT_GRAPH_SECRET_SUFFIX)).toEqual(malformed);
    expect(secrets.calls.some((call) => call.startsWith("remove:"))).toBe(false);
  });

  it("fails status closed when the secret store cannot be read", async () => {
    const secrets = memorySecrets({ failGet: true });
    const graph = provider(secrets.service, vi.fn() as unknown as typeof fetch);
    expect(await graph.status()).toMatchObject({ state: "error", grantedCapabilities: [] });
  });

  it("refuses credential mutation when Harness commit admission is absent", async () => {
    const secrets = memorySecrets();
    const fetchImplementation = (async (input: RequestInfo | URL) =>
      jsonResponse(tokenBody("offline_access Mail.Read"))) as typeof fetch;
    const graph = provider(secrets.service, fetchImplementation);
    const flow = await graph.connect(["mail.read"], lifecycle());
    await approve(flow);
    await expect(graph.poll(flow.flowId)).rejects.toThrow(/commit admission/u);
    expect(secrets.values.has(MICROSOFT_GRAPH_SECRET_SUFFIX)).toBe(false);
  });

  it("uses admitted package-scoped disconnect, is idempotent, and clears uncertainty", async () => {
    const secrets = memorySecrets();
    secrets.values.set(MICROSOFT_GRAPH_SECRET_SUFFIX, storedCredential());
    const graph = provider(secrets.service, vi.fn() as unknown as typeof fetch);
    const context = lifecycle();
    await graph.disconnect(context);
    await graph.disconnect(context);
    expect(context.beginCommit).toHaveBeenCalledTimes(2);
    expect(
      secrets.calls.filter((call) => call === `remove:${MICROSOFT_GRAPH_SECRET_SUFFIX}`),
    ).toHaveLength(2);
    expect(await graph.status()).toMatchObject({ state: "not_connected" });
  });

  it("keeps verified disconnect authoritative over a late admitted poll", async () => {
    const secrets = memorySecrets();
    let releaseToken!: () => void;
    let markTokenStarted!: () => void;
    const tokenStarted = new Promise<void>((resolve) => {
      markTokenStarted = resolve;
    });
    const tokenGate = new Promise<void>((resolve) => {
      releaseToken = resolve;
    });
    const fetchImplementation = (async (input: RequestInfo | URL) => {
      markTokenStarted();
      await tokenGate;
      return jsonResponse(tokenBody("offline_access Mail.Read"));
    }) as typeof fetch;
    const graph = provider(secrets.service, fetchImplementation);
    const flow = await graph.connect(["mail.read"], lifecycle());
    await approve(flow);
    const polling = graph.poll(flow.flowId, lifecycle());
    await tokenStarted;
    await graph.disconnect(lifecycle());
    releaseToken();
    await expect(polling).rejects.toThrow(/superseded/u);
    expect(await graph.status()).toMatchObject({
      state: "not_connected",
      grantedCapabilities: [],
    });
  });

  it("fails closed when disconnect removal does not settle", async () => {
    const secrets = memorySecrets({ failRemove: true });
    secrets.values.set(MICROSOFT_GRAPH_SECRET_SUFFIX, storedCredential());
    const graph = provider(secrets.service, vi.fn() as unknown as typeof fetch);
    await expect(graph.disconnect(lifecycle())).rejects.toThrow(/remove failure/u);
    expect(await graph.status()).toMatchObject({ state: "error", grantedCapabilities: [] });
  });
});

describe("MicrosoftGraphProvider tools", () => {
  it("invalidates a rejected access token so the next preparation refreshes it", async () => {
    const secrets = memorySecrets();
    let tokenRequests = 0;
    let graphRequests = 0;
    const fetchImplementation = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/token")) {
        tokenRequests += 1;
        return jsonResponse(tokenBody("offline_access Mail.Read", String(tokenRequests)));
      }
      graphRequests += 1;
      if (graphRequests === 1) return new Response(null, { status: 401 });
      return jsonResponse({ value: [] });
    }) as typeof fetch;
    const graph = provider(secrets.service, fetchImplementation);
    await authorize(graph);

    await expect(graph.invoke("microsoft365.mail.search", {})).rejects.toThrow(/session expired/u);
    await graph.prepare(lifecycle());
    await expect(graph.invoke("microsoft365.mail.search", {})).resolves.toEqual({
      mailbox: UNKNOWN_MAILBOX,
      messages: [],
      hasMore: false,
    });
    expect(tokenRequests).toBe(2);
  });

  it.each([
    [400, /could not accept/u],
    [401, /session expired/u],
    [403, /denied/u],
    [404, /not found/u],
    [409, /changed or conflicts/u],
    [429, /rate limiting/u],
  ])("surfaces a safe public error for Graph HTTP %i", async (status, message) => {
    const secrets = memorySecrets();
    const fetchImplementation = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/token")) return jsonResponse(tokenBody("offline_access Mail.Read"));
      return jsonResponse({ error: { code: "fixture" } }, status);
    }) as typeof fetch;
    const graph = provider(secrets.service, fetchImplementation);
    await authorize(graph);

    await expect(graph.invoke("microsoft365.mail.search", {})).rejects.toThrow(message);
  });

  it("marks a write refused with a non-JSON body as unchanged", async () => {
    const secrets = memorySecrets();
    const fetchImplementation = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/token")) return jsonResponse(tokenBody("offline_access Mail.ReadWrite"));
      return new Response("<html>Access denied by proxy</html>", {
        status: 403,
        headers: { "content-type": "text/html" },
      });
    }) as typeof fetch;
    const graph = provider(secrets.service, fetchImplementation);
    await authorize(graph, ["mail.organize"]);

    await expect(
      graph.invoke("microsoft365.mail.folder.create", { displayName: "Projects" }, invocation()),
    ).rejects.toMatchObject({ unchanged: true, message: expect.stringMatching(/denied/u) });
  });

  it("reports a write cancelled after Microsoft refused it as cancelled and unchanged", async () => {
    const secrets = memorySecrets();
    const commit = new AbortController();
    const fetchImplementation = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/token")) return jsonResponse(tokenBody("offline_access Mail.ReadWrite"));
      const body = new ReadableStream<Uint8Array>({
        start(stream) {
          init?.signal?.addEventListener("abort", () =>
            stream.error(new DOMException("aborted", "AbortError")),
          );
        },
      });
      queueMicrotask(() => commit.abort());
      return new Response(body, { status: 409, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    const graph = provider(secrets.service, fetchImplementation);
    await authorize(graph, ["mail.organize"]);

    await expect(
      graph.invoke(
        "microsoft365.mail.folder.create",
        { displayName: "Projects" },
        {
          signal: new AbortController().signal,
          writeApproved: true,
          beginCommit: async () => commit.signal,
        },
      ),
    ).rejects.toMatchObject({ unchanged: true, message: expect.stringMatching(/cancelled/u) });
  });

  it("marks a move whose destination check is refused as unchanged without moving", async () => {
    const secrets = memorySecrets();
    const requests: string[] = [];
    const fetchImplementation = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/token")) return jsonResponse(tokenBody("offline_access Mail.ReadWrite"));
      requests.push(`${init?.method ?? "GET"} ${new URL(url).pathname}`);
      if (
        url.includes("/mailFolders/deleteditems?") ||
        url.includes("/mailFolders/recoverableitemsdeletions?")
      ) {
        return jsonResponse({ id: "opaque-deletion-id" });
      }
      return jsonResponse({ error: { code: "ErrorItemNotFound" } }, 404);
    }) as typeof fetch;
    const graph = provider(secrets.service, fetchImplementation);
    await authorize(graph, ["mail.organize"]);

    await expect(
      graph.invoke(
        "microsoft365.mail.message.move",
        { messageId: "message-1", destinationFolderId: "missing-folder" },
        invocation(),
      ),
    ).rejects.toMatchObject({ unchanged: true });
    expect(requests.some((request) => request.startsWith("POST "))).toBe(false);
  });

  it.each([
    [409, true],
    [400, true],
    [429, true],
    [408, false],
    [503, false],
  ])("marks a write refused with HTTP %i as unchanged: %s", async (status, unchanged) => {
    const secrets = memorySecrets();
    const fetchImplementation = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/token")) {
        return jsonResponse(tokenBody("offline_access Mail.ReadWrite"));
      }
      return jsonResponse({ error: { code: "fixture" } }, status);
    }) as typeof fetch;
    const graph = provider(secrets.service, fetchImplementation);
    await authorize(graph, ["mail.organize"]);

    const failure = await graph
      .invoke("microsoft365.mail.folder.create", { displayName: "Projects" }, invocation())
      .then(
        () => expect.unreachable("a refused write must reject"),
        (error: unknown) => error,
      );
    // Harness settles an admitted write only when the provider proves nothing changed.
    expect((failure as { readonly unchanged?: boolean }).unchanged === true).toBe(unchanged);
  });

  it("does not revoke an in-flight read during routine access-token refresh", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const secrets = memorySecrets();
    let releaseGraph!: () => void;
    const graphGate = new Promise<void>((resolve) => {
      releaseGraph = resolve;
    });
    let markGraphStarted!: () => void;
    const graphStarted = new Promise<void>((resolve) => {
      markGraphStarted = resolve;
    });
    const fetchImplementation = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/token")) return jsonResponse(tokenBody("offline_access Mail.Read"));
      markGraphStarted();
      await graphGate;
      return jsonResponse({ value: [] });
    }) as typeof fetch;
    const graph = provider(secrets.service, fetchImplementation);
    try {
      await authorize(graph);
      const invocation = graph.invoke("microsoft365.mail.search", {});
      await graphStarted;
      vi.setSystemTime(Date.now() + 3_550_000);
      await graph.prepare(lifecycle());
      releaseGraph();
      await expect(invocation).resolves.toEqual({
        mailbox: UNKNOWN_MAILBOX,
        messages: [],
        hasMore: false,
      });
    } finally {
      releaseGraph?.();
      vi.useRealTimers();
    }
  });

  it("describes every tool input field for the agent", () => {
    type JsonSchemaNode = Record<string, unknown>;
    // Effect places a checked field's description inside its allOf refinements.
    const described = (schema: JsonSchemaNode) =>
      "description" in schema ||
      ((schema.allOf ?? []) as ReadonlyArray<JsonSchemaNode>).some(
        (member) => "description" in member,
      );
    const missing: Array<string> = [];
    for (const tool of MICROSOFT_GRAPH_TOOLS) {
      const document = Schema.toJsonSchemaDocument(tool.input);
      const definitions = (document.definitions ?? {}) as Record<string, JsonSchemaNode>;
      const visit = (value: JsonSchemaNode, path: string) => {
        const schema =
          typeof value.$ref === "string"
            ? { ...definitions[value.$ref.split("/").pop()!], ...value }
            : value;
        for (const [key, child] of Object.entries(
          (schema.properties ?? {}) as Record<string, JsonSchemaNode>,
        )) {
          const childPath = `${path}.${key}`;
          if (!described(child)) missing.push(childPath);
          visit(child, childPath);
        }
        if (schema.items && typeof schema.items === "object") {
          visit(schema.items as JsonSchemaNode, `${path}[]`);
        }
        for (const member of [
          ...((schema.anyOf ?? []) as ReadonlyArray<JsonSchemaNode>),
          ...((schema.allOf ?? []) as ReadonlyArray<JsonSchemaNode>),
        ]) {
          visit(member, path);
        }
      };
      visit(document.schema as JsonSchemaNode, tool.name);
    }
    expect(missing).toEqual([]);
  });

  it("projects mail discovery and exact bodies without retaining Graph fields", async () => {
    const secrets = memorySecrets();
    const calls: Array<{ readonly url: string; readonly init?: RequestInit }> = [];
    const fetchImplementation = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, init });
      if (url.endsWith("/token")) return jsonResponse(tokenBody("offline_access Mail.Read"));
      if (url.includes("/me/messages?")) {
        return jsonResponse({
          value: [
            {
              id: "message-1",
              subject: "Budget",
              from: { emailAddress: { name: "Person", address: "person@example.edu" } },
              receivedDateTime: "2026-07-15T10:00:00Z",
              isRead: false,
              bodyPreview: "Quarterly budget review",
              hasAttachments: true,
              fixtureProperty: { preserved: true },
            },
            {
              id: "message-2",
              subject: "System notice",
              from: { emailAddress: null },
              receivedDateTime: "2026-07-15T11:00:00Z",
              isRead: true,
              bodyPreview: null,
              hasAttachments: false,
            },
          ],
          "@odata.nextLink": "https://graph.microsoft.com/v1.0/ignored",
        });
      }
      return jsonResponse({
        id: "message-1",
        subject: "Budget",
        from: { emailAddress: { name: "Person", address: "person@example.edu" } },
        receivedDateTime: "2026-07-15T10:00:00Z",
        isRead: false,
        flag: {
          flagStatus: "flagged",
          dueDateTime: { dateTime: "2026-07-16T00:00:00", timeZone: "UTC" },
        },
        body: { contentType: "html", content: "<p>Complete email body</p>" },
        toRecipients: [{ emailAddress: { address: "recipient@example.edu" } }],
        fixtureProperty: { preserved: true },
      });
    }) as typeof fetch;
    const graph = provider(secrets.service, fetchImplementation);
    await authorize(graph);
    const result = await graph.invoke("microsoft365.mail.search", {
      query: 'budget "Q4"',
      limit: 5,
    });
    expect(result).toEqual({
      mailbox: UNKNOWN_MAILBOX,
      messages: [
        {
          id: "message-1",
          subject: "Budget",
          from: { name: "Person", address: "person@example.edu" },
          receivedDateTime: "2026-07-15T10:00:00Z",
          isRead: false,
          flagStatus: null,
          preview: "Quarterly budget review",
          previewIsPartial: true,
          hasAttachments: true,
        },
        {
          id: "message-2",
          subject: "System notice",
          from: null,
          receivedDateTime: "2026-07-15T11:00:00Z",
          isRead: true,
          flagStatus: null,
          preview: null,
          previewIsPartial: false,
          hasAttachments: false,
        },
      ],
      hasMore: true,
    });
    await expect(
      graph.invoke("microsoft365.mail.get", { messageId: "message/id?fixture" }),
    ).resolves.toEqual({
      mailbox: UNKNOWN_MAILBOX,
      id: "message-1",
      subject: "Budget",
      from: { name: "Person", address: "person@example.edu" },
      receivedDateTime: "2026-07-15T10:00:00Z",
      isRead: false,
      flagStatus: "flagged",
      body: {
        contentType: "html",
        content: "<p>Complete email body</p>",
        truncated: false,
      },
    });
    expect(calls.filter(({ url }) => url.includes("/me/messages?"))).toHaveLength(1);
    const graphUrl = calls.find(({ url }) => url.includes("/me/messages?"))?.url ?? "";
    expect(graphUrl.startsWith("https://graph.microsoft.com/v1.0/me/messages?")).toBe(true);
    expect(graphUrl).toContain("%24top=5");
    expect(decodeURIComponent(graphUrl)).toContain(
      "$select=id,subject,from,receivedDateTime,isRead,flag,bodyPreview,hasAttachments",
    );
    expect(graphUrl).not.toContain("Q4%22");
    expect(calls.at(-1)?.url).toBe(
      "https://graph.microsoft.com/v1.0/me/messages/message%2Fid%3Ffixture?%24select=id%2Csubject%2Cfrom%2CreceivedDateTime%2CisRead%2Cflag%2Cbody",
    );
    expect(new Headers(calls.at(-1)?.init?.headers).get("Prefer")).toBe(
      'outlook.body-content-type="text"',
    );
    expect(calls.at(-1)?.init?.method).toBe("GET");
  });

  it("finds shared free time across offsets and marks an inaccessible calendar provisional", async () => {
    const graph = provider(memorySecrets().service, async (input, init) => {
      if (String(input).endsWith("/token")) {
        const claims = Buffer.from(
          JSON.stringify({
            aud: "https://graph.microsoft.com",
            tid: TEST_CONFIGURATION.tenantId,
            oid: TEST_CONFIGURATION.clientId,
            upn: "signin-only@example.edu",
          }),
        ).toString("base64url");
        return jsonResponse({
          ...tokenBody("offline_access Calendars.Read"),
          [accessField]: `fixture.${claims}.fixture`,
        });
      }
      expect(String(input)).toBe("https://graph.microsoft.com/v1.0/me/calendar/getSchedule");
      expect(JSON.parse(String(init?.body))).toEqual({
        schedules: ["organizer@example.edu", "guest@example.edu", "unknown@example.edu"],
        startTime: { dateTime: "2026-12-01T17:00:00.000", timeZone: "UTC" },
        endTime: { dateTime: "2026-12-01T18:00:00.000", timeZone: "UTC" },
        availabilityViewInterval: 5,
      });
      return jsonResponse({
        value: [
          {
            scheduleId: "Guest@example.edu",
            availabilityView: "000110000002",
            scheduleItems: [{ subject: "Private" }],
          },
          { scheduleId: "organizer@example.edu", availabilityView: "200000000000" },
          {
            scheduleId: "unknown@example.edu",
            availabilityView: "000000000000",
            error: { responseCode: "ErrorNoFreeBusyAccess" },
          },
        ],
      });
    });
    await authorize(graph, ["calendar.read"]);
    await expect(
      graph.invoke("microsoft365.calendar.meeting-times", {
        organizerAddress: "Organizer@example.edu",
        attendees: ["guest@example.edu", "unknown@example.edu"],
        start: "2026-12-01T09:00:00-08:00",
        end: "2026-12-01T10:00:00-08:00",
        durationMinutes: 30,
      }),
    ).resolves.toEqual({
      checked: ["organizer@example.edu", "guest@example.edu"],
      unknown: ["unknown@example.edu"],
      provisional: true,
      slots: [{ start: "2026-12-01T17:25:00.000Z", end: "2026-12-01T17:55:00.000Z" }],
    });
  });

  it("offers at most three distinct meeting times backed by calendar availability", async () => {
    const addresses = ["organizer@example.edu", "guest@example.edu"];
    let schedules: Array<{ scheduleId: string; availabilityView: string }> = [];
    const graph = provider(memorySecrets().service, async (input) =>
      String(input).endsWith("/token")
        ? jsonResponse(tokenBody("offline_access Calendars.Read"))
        : jsonResponse({ value: schedules }),
    );
    await authorize(graph, ["calendar.read"]);
    const findTimes = () =>
      graph.invoke("microsoft365.calendar.meeting-times", {
        organizerAddress: addresses[0],
        attendees: [addresses[1]],
        start: "2026-12-01T17:00:00Z",
        end: "2026-12-01T18:00:00Z",
        durationMinutes: 15,
      });

    await expect(findTimes()).resolves.toEqual({
      checked: [],
      unknown: addresses,
      provisional: true,
      slots: [],
    });
    schedules = addresses.map((scheduleId) => ({ scheduleId, availabilityView: "222222222222" }));
    await expect(findTimes()).resolves.toEqual({
      checked: addresses,
      unknown: [],
      provisional: false,
      slots: [],
    });
    schedules = addresses.map((scheduleId) => ({ scheduleId, availabilityView: "000000000000" }));
    await expect(findTimes()).resolves.toEqual({
      checked: addresses,
      unknown: [],
      provisional: false,
      slots: [
        { start: "2026-12-01T17:00:00.000Z", end: "2026-12-01T17:15:00.000Z" },
        { start: "2026-12-01T17:15:00.000Z", end: "2026-12-01T17:30:00.000Z" },
        { start: "2026-12-01T17:30:00.000Z", end: "2026-12-01T17:45:00.000Z" },
      ],
    });
  });

  it("keeps calendar discovery light and reads one complete event", async () => {
    const secrets = memorySecrets();
    const calls: string[] = [];
    const fetchImplementation = (async (input: RequestInfo | URL) => {
      const url = String(input);
      calls.push(url);
      if (url.endsWith("/token")) return jsonResponse(tokenBody("offline_access Calendars.Read"));
      if (url.endsWith("/me/events/event%2Fid%3Ffixture")) {
        return jsonResponse({
          id: "event-1",
          subject: "Review",
          start: { dateTime: "2026-07-15T09:00:00", timeZone: "Pacific Standard Time" },
          end: { dateTime: "2026-07-15T10:00:00", timeZone: "Pacific Standard Time" },
          location: { displayName: "Online" },
          responseStatus: { response: "tentativelyAccepted", time: "2026-07-14T16:00:00Z" },
          attendees: [
            {
              emailAddress: { name: "Person", address: "person@example.edu" },
              type: "required",
              status: { response: "accepted" },
            },
          ],
          webLink: "https://outlook.office.com/calendar/event-1",
          body: { contentType: "html", content: "<p>Complete agenda</p>" },
          fixtureProperty: { preserved: true },
        });
      }
      return jsonResponse({
        value: [
          {
            id: "event-1",
            subject: "Review",
            start: { dateTime: "2026-07-15T09:00:00", timeZone: "Pacific Standard Time" },
            end: { dateTime: "2026-07-15T10:00:00", timeZone: "Pacific Standard Time" },
            location: { displayName: "Online" },
            organizer: { emailAddress: { name: "Person", address: "person@example.edu" } },
            responseStatus: { response: "accepted", time: "2026-07-14T16:00:00Z" },
            bodyPreview: "Complete agenda",
            hasAttachments: true,
            fixtureProperty: { preserved: true },
          },
          {
            id: "event-2",
            subject: "System event",
            start: { dateTime: "2026-07-15T11:00:00", timeZone: "Pacific Standard Time" },
            end: { dateTime: "2026-07-15T12:00:00", timeZone: "Pacific Standard Time" },
            location: null,
            organizer: { emailAddress: null },
            bodyPreview: null,
            hasAttachments: false,
          },
        ],
        "@odata.nextLink": "https://graph.microsoft.com/v1.0/ignored-calendar-page",
      });
    }) as typeof fetch;
    const graph = provider(secrets.service, fetchImplementation);
    await authorize(graph, ["calendar.read"]);
    const result = await graph.invoke("microsoft365.calendar.events", {
      start: "2026-07-15T00:00:00-07:00",
      end: "2026-07-16T00:00:00-07:00",
    });
    expect(result).toEqual({
      events: [
        {
          id: "event-1",
          subject: "Review",
          start: { dateTime: "2026-07-15T09:00:00", timeZone: "Pacific Standard Time" },
          end: { dateTime: "2026-07-15T10:00:00", timeZone: "Pacific Standard Time" },
          location: "Online",
          organizer: { name: "Person", address: "person@example.edu" },
          responseStatus: { response: "accepted", time: "2026-07-14T16:00:00Z" },
          preview: "Complete agenda",
          previewIsPartial: true,
          hasAttachments: true,
        },
        {
          id: "event-2",
          subject: "System event",
          start: { dateTime: "2026-07-15T11:00:00", timeZone: "Pacific Standard Time" },
          end: { dateTime: "2026-07-15T12:00:00", timeZone: "Pacific Standard Time" },
          location: null,
          organizer: null,
          responseStatus: null,
          preview: null,
          previewIsPartial: false,
          hasAttachments: false,
        },
      ],
      hasMore: true,
    });
    const calendarUrl = calls.find((url) => url.includes("/me/calendarView?")) ?? "";
    expect(calendarUrl.startsWith("https://graph.microsoft.com/v1.0/me/calendarView?")).toBe(true);
    expect(decodeURIComponent(calendarUrl)).toContain(
      "$select=id,subject,start,end,location,organizer,responseStatus,bodyPreview,hasAttachments",
    );
    await expect(
      graph.invoke("microsoft365.calendar.event.get", { eventId: "event/id?fixture" }),
    ).resolves.toEqual({
      id: "event-1",
      subject: "Review",
      start: { dateTime: "2026-07-15T09:00:00", timeZone: "Pacific Standard Time" },
      end: { dateTime: "2026-07-15T10:00:00", timeZone: "Pacific Standard Time" },
      location: "Online",
      responseStatus: { response: "tentativelyAccepted", time: "2026-07-14T16:00:00Z" },
      attendees: [
        {
          emailAddress: { name: "Person", address: "person@example.edu" },
          type: "required",
          response: "accepted",
        },
      ],
      webLink: "https://outlook.office.com/calendar/event-1",
      body: {
        contentType: "html",
        content: "<p>Complete agenda</p>",
        truncated: false,
      },
    });
    expect(calls.at(-1)).toBe("https://graph.microsoft.com/v1.0/me/events/event%2Fid%3Ffixture");
  });

  it("projects attachment metadata and readable content under the existing read capabilities", async () => {
    const secrets = memorySecrets();
    const graphCalls: string[] = [];
    const attachment = {
      "@odata.type": "#microsoft.graph.fileAttachment",
      id: "attachment/id?fixture",
      name: "review.txt",
      contentType: "text/plain",
      size: 6,
      isInline: false,
      lastModifiedDateTime: "2026-07-15T12:00:00Z",
      contentBytes: "cmV2aWV3",
      fixtureProperty: { preserved: true },
    };
    const itemAttachment = {
      "@odata.type": "microsoft.graph.itemAttachment",
      id: "attachment/id?fixture",
      name: "Attached event",
      contentType: null,
      size: 1_024,
      isInline: false,
      lastModifiedDateTime: "2026-07-15T13:00:00Z",
      item: {
        "@odata.type": "microsoft.graph.event",
        id: "attached-event",
        subject: "Full attached event",
        start: { dateTime: "2026-07-16T09:00:00", timeZone: "UTC" },
        end: { dateTime: "2026-07-16T10:00:00", timeZone: "UTC" },
        location: { displayName: "Room 1" },
        body: { contentType: "html", content: "<p>Attached event body</p>" },
        fixtureProperty: { preserved: true },
      },
      fixtureProperty: { preserved: true },
    };
    const fetchImplementation = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/token")) {
        return jsonResponse(tokenBody("offline_access Mail.Read Calendars.Read"));
      }
      graphCalls.push(url);
      if (url.includes("/attachments?")) {
        return jsonResponse({
          value: [attachment],
          "@odata.nextLink": "https://example.invalid/next",
        });
      }
      if (url.includes("/events/")) return jsonResponse(itemAttachment);
      if (url.endsWith("/$value")) return new Response("review");
      return jsonResponse(attachment);
    }) as typeof fetch;
    const graph = provider(secrets.service, fetchImplementation);
    await authorize(graph, ["mail.read", "calendar.read"]);

    const listedFile = {
      kind: "file",
      id: "attachment/id?fixture",
      name: "review.txt",
      contentType: "text/plain",
      size: 6,
      isInline: false,
      lastModifiedDateTime: "2026-07-15T12:00:00Z",
      category: "text",
    };
    await expect(
      graph.invoke("microsoft365.mail.attachments.list", {
        messageId: "message/id?fixture",
        limit: 3,
      }),
    ).resolves.toEqual({ mailbox: UNKNOWN_MAILBOX, attachments: [listedFile], hasMore: true });
    await expect(
      graph.invoke("microsoft365.mail.attachment.get", {
        messageId: "message/id?fixture",
        attachmentId: "attachment/id?fixture",
      }),
    ).resolves.toEqual({
      mailbox: UNKNOWN_MAILBOX,
      kind: "file",
      id: "attachment/id?fixture",
      name: "review.txt",
      contentType: "text/plain",
      size: 6,
      isInline: false,
      lastModifiedDateTime: "2026-07-15T12:00:00Z",
      classification: { category: "text", reasons: [".txt name"] },
      content: { status: "text", text: "review", truncated: false },
    });
    await expect(
      graph.invoke("microsoft365.calendar.event.attachments.list", {
        eventId: "event/id?fixture",
        limit: 4,
      }),
    ).resolves.toEqual({ attachments: [listedFile], hasMore: true });
    await expect(
      graph.invoke("microsoft365.calendar.event.attachment.get", {
        eventId: "event/id?fixture",
        attachmentId: "attachment/id?fixture",
      }),
    ).resolves.toEqual({
      kind: "item",
      id: "attachment/id?fixture",
      name: "Attached event",
      contentType: null,
      size: 1_024,
      isInline: false,
      lastModifiedDateTime: "2026-07-15T13:00:00Z",
      item: {
        kind: "event",
        id: "attached-event",
        subject: "Full attached event",
        start: { dateTime: "2026-07-16T09:00:00", timeZone: "UTC" },
        end: { dateTime: "2026-07-16T10:00:00", timeZone: "UTC" },
        location: "Room 1",
        body: {
          contentType: "html",
          content: "<p>Attached event body</p>",
          truncated: false,
        },
      },
    });

    const metadataQuery =
      "?%24select=id%2Cname%2CcontentType%2Csize%2CisInline%2ClastModifiedDateTime";
    expect(graphCalls).toEqual([
      "https://graph.microsoft.com/v1.0/me/messages/message%2Fid%3Ffixture/attachments?%24top=3&%24select=id%2Cname%2CcontentType%2Csize%2CisInline%2ClastModifiedDateTime",
      `https://graph.microsoft.com/v1.0/me/messages/message%2Fid%3Ffixture/attachments/attachment%2Fid%3Ffixture${metadataQuery}`,
      "https://graph.microsoft.com/v1.0/me/messages/message%2Fid%3Ffixture/attachments/attachment%2Fid%3Ffixture/$value",
      "https://graph.microsoft.com/v1.0/me/events/event%2Fid%3Ffixture/attachments?%24top=4&%24select=id%2Cname%2CcontentType%2Csize%2CisInline%2ClastModifiedDateTime",
      `https://graph.microsoft.com/v1.0/me/events/event%2Fid%3Ffixture/attachments/attachment%2Fid%3Ffixture${metadataQuery}`,
      "https://graph.microsoft.com/v1.0/me/events/event%2Fid%3Ffixture/attachments/attachment%2Fid%3Ffixture?$expand=microsoft.graph.itemattachment/item",
    ]);
  });

  it("accepts both documented attachment discriminator spellings on every read path", async () => {
    const secrets = memorySecrets();
    let attachmentType = "#microsoft.graph.fileAttachment";
    const metadata = {
      kind: "file" as const,
      id: "attachment-1",
      name: "fixture.bin",
      contentType: "application/octet-stream",
      size: 1,
      isInline: false,
      lastModifiedDateTime: "2026-07-15T12:00:00Z",
    };
    const fetchImplementation = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/token")) {
        return jsonResponse(tokenBody("offline_access Mail.Read Calendars.Read"));
      }
      const attachment = {
        "@odata.type": attachmentType,
        id: metadata.id,
        name: metadata.name,
        contentType: metadata.contentType,
        size: metadata.size,
        isInline: metadata.isInline,
        lastModifiedDateTime: metadata.lastModifiedDateTime,
        contentBytes: "eA==",
        fixtureProperty: { preserved: true },
      };
      return url.includes("/attachments?")
        ? jsonResponse({ value: [attachment] })
        : jsonResponse(attachment);
    }) as typeof fetch;
    const graph = provider(secrets.service, fetchImplementation);
    await authorize(graph, ["mail.read", "calendar.read"]);

    // Graph's base64 contentBytes is never forwarded; an unrecognized binary is metadata only.
    const unreadable = {
      ...metadata,
      classification: { category: "other", reasons: ["application/octet-stream type"] },
      content: {
        status: "unsupported",
        reason: "This file type cannot be read here (application/octet-stream type).",
        retryable: false,
        note: expect.stringContaining("Do not decode"),
      },
    };
    const listed = { ...metadata, category: "other" };
    const reads = [
      {
        tool: "microsoft365.mail.attachments.list",
        input: { messageId: "message-1", limit: 1 },
        expected: { mailbox: UNKNOWN_MAILBOX, attachments: [listed], hasMore: false },
      },
      {
        tool: "microsoft365.mail.attachment.get",
        input: { messageId: "message-1", attachmentId: "attachment-1" },
        expected: { mailbox: UNKNOWN_MAILBOX, ...unreadable },
      },
      {
        tool: "microsoft365.calendar.event.attachments.list",
        input: { eventId: "event-1", limit: 1 },
        expected: { attachments: [listed], hasMore: false },
      },
      {
        tool: "microsoft365.calendar.event.attachment.get",
        input: { eventId: "event-1", attachmentId: "attachment-1" },
        expected: unreadable,
      },
    ] as const;
    for (attachmentType of ["#microsoft.graph.fileAttachment", "microsoft.graph.fileAttachment"]) {
      for (const { tool, input, expected } of reads) {
        await expect(graph.invoke(tool, input)).resolves.toEqual(expected);
      }
    }
  });

  it("projects attached message variants and empty item IDs through the fixed shape", async () => {
    const secrets = memorySecrets();
    let attachedItemType = "#microsoft.graph.eventMessageRequest";
    const fetchImplementation = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/token")) return jsonResponse(tokenBody("offline_access Mail.Read"));
      return jsonResponse({
        "@odata.type": "#microsoft.graph.itemAttachment",
        id: "attachment-1",
        name: "Meeting request",
        contentType: null,
        size: 2_048,
        isInline: false,
        lastModifiedDateTime: "2026-07-15T13:00:00Z",
        item: {
          "@odata.type": attachedItemType,
          id: "",
          subject: "Planning session",
          from: { emailAddress: { name: "Person", address: "person@example.edu" } },
          receivedDateTime: "2026-07-15T12:30:00Z",
          isRead: false,
          body: { contentType: "text", content: "Please review." },
          event: { privateNestedField: true },
          fixtureProperty: { preserved: true },
        },
        fixtureProperty: { preserved: true },
      });
    }) as typeof fetch;
    const graph = provider(secrets.service, fetchImplementation);
    await authorize(graph);

    const projectedAttachment = {
      mailbox: UNKNOWN_MAILBOX,
      kind: "item",
      id: "attachment-1",
      name: "Meeting request",
      contentType: null,
      size: 2_048,
      isInline: false,
      lastModifiedDateTime: "2026-07-15T13:00:00Z",
      item: {
        kind: "message",
        id: null,
        subject: "Planning session",
        from: { name: "Person", address: "person@example.edu" },
        receivedDateTime: "2026-07-15T12:30:00Z",
        isRead: false,
        body: { contentType: "text", content: "Please review.", truncated: false },
      },
    };
    await expect(
      graph.invoke("microsoft365.mail.attachment.get", {
        messageId: "message-1",
        attachmentId: "attachment-1",
      }),
    ).resolves.toEqual(projectedAttachment);
    attachedItemType = "microsoft.graph.calendarSharingMessage";
    await expect(
      graph.invoke("microsoft365.mail.attachment.get", {
        messageId: "message-1",
        attachmentId: "attachment-1",
      }),
    ).resolves.toEqual(projectedAttachment);
  });

  it("projects attached contacts through a fixed shape", async () => {
    const secrets = memorySecrets();
    const fetchImplementation = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/token")) return jsonResponse(tokenBody("offline_access Mail.Read"));
      return jsonResponse({
        "@odata.type": "#microsoft.graph.itemAttachment",
        id: "attachment-1",
        name: "Contact",
        contentType: null,
        size: 512,
        isInline: false,
        lastModifiedDateTime: "2026-07-15T13:00:00Z",
        item: {
          "@odata.type": "microsoft.graph.contact",
          id: null,
          displayName: "Example Person",
          emailAddresses: [
            {
              name: "Example Person",
              address: "person@example.edu",
              fixtureNestedProperty: true,
            },
          ],
          fixtureProperty: { preserved: true },
        },
        fixtureProperty: { preserved: true },
      });
    }) as typeof fetch;
    const graph = provider(secrets.service, fetchImplementation);
    await authorize(graph);

    await expect(
      graph.invoke("microsoft365.mail.attachment.get", {
        messageId: "message-1",
        attachmentId: "attachment-1",
      }),
    ).resolves.toEqual({
      mailbox: UNKNOWN_MAILBOX,
      kind: "item",
      id: "attachment-1",
      name: "Contact",
      contentType: null,
      size: 512,
      isInline: false,
      lastModifiedDateTime: "2026-07-15T13:00:00Z",
      item: {
        kind: "contact",
        id: null,
        displayName: "Example Person",
        emailAddresses: [{ name: "Example Person", address: "person@example.edu" }],
      },
    });
  });

  it("rejects unknown attached item discriminators", async () => {
    const secrets = memorySecrets();
    const fetchImplementation = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/token")) return jsonResponse(tokenBody("offline_access Mail.Read"));
      return jsonResponse({
        "@odata.type": "microsoft.graph.itemAttachment",
        id: "attachment-1",
        name: "Future item",
        contentType: null,
        size: 512,
        isInline: false,
        lastModifiedDateTime: null,
        item: {
          "@odata.type": "#microsoft.graph.futureItem",
          id: "nested-1",
          fixtureProperty: { preserved: true },
        },
      });
    }) as typeof fetch;
    const graph = provider(secrets.service, fetchImplementation);
    await authorize(graph);

    await expect(
      graph.invoke("microsoft365.mail.attachment.get", {
        messageId: "message-1",
        attachmentId: "attachment-1",
      }),
    ).rejects.toThrow(/unsupported attached item type/u);
  });

  it("creates an unsent draft with attachments and projects its receipt", async () => {
    const secrets = memorySecrets();
    const graphCalls: Array<{ readonly url: string; readonly init?: RequestInit }> = [];
    const fetchImplementation = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/token")) return jsonResponse(tokenBody("offline_access Mail.ReadWrite"));
      graphCalls.push({ url, init });
      return jsonResponse(
        {
          id: "draft-1",
          subject: "Review",
          toRecipients: [{ emailAddress: { address: "person@example.edu" } }],
          ccRecipients: [],
          bccRecipients: [],
          isDraft: true,
          webLink: " \nhttps://outlook.office.com/mail/draft-1\t",
          fixtureProperty: { preserved: true },
        },
        201,
      );
    }) as typeof fetch;
    const graph = provider(secrets.service, fetchImplementation);
    await authorize(graph, ["mail.draft.create"]);

    await expect(
      graph.invoke(
        "microsoft365.mail.draft.create",
        {
          to: ["person@example.edu"],
          subject: "Review",
          body: "Please review this draft.",
          attachments: [
            {
              name: "review.txt",
              contentBytes: "cmV2aWV3",
              contentType: "text/plain",
            },
            { name: "empty.txt", contentBytes: "" },
          ],
        },
        invocation(),
      ),
    ).resolves.toEqual({
      id: "draft-1",
      subject: "Review",
      isDraft: true,
      webLink: "https://outlook.office.com/mail/draft-1",
      to: [{ name: null, address: "person@example.edu" }],
      cc: [],
      bcc: [],
    });
    expect(graphCalls).toHaveLength(1);
    expect(graphCalls[0]?.url).toBe("https://graph.microsoft.com/v1.0/me/messages");
    expect(graphCalls[0]?.init?.method).toBe("POST");
    expect(JSON.parse(String(graphCalls[0]?.init?.body))).toEqual({
      subject: "Review",
      body: { contentType: "text", content: "Please review this draft." },
      toRecipients: [{ emailAddress: { address: "person@example.edu" } }],
      ccRecipients: [],
      bccRecipients: [],
      attachments: [
        {
          "@odata.type": "#microsoft.graph.fileAttachment",
          name: "review.txt",
          contentBytes: "cmV2aWV3",
          contentType: "text/plain",
        },
        {
          "@odata.type": "#microsoft.graph.fileAttachment",
          name: "empty.txt",
          contentBytes: "",
        },
      ],
    });
  });

  it("creates a recipient-free unsent draft through only the draft endpoint", async () => {
    const { graph, graphCalls } = replyGraph(() =>
      jsonResponse(
        {
          id: "recipient-free-draft",
          subject: "[TritonAI QA] Connection check",
          isDraft: true,
          toRecipients: [],
          ccRecipients: [],
          bccRecipients: [],
        },
        201,
      ),
    );
    await authorize(graph, ["mail.draft.create"]);

    await expect(
      graph.invoke(
        "microsoft365.mail.draft.create",
        {
          to: [],
          subject: "[TritonAI QA] Connection check",
          body: "Unsent connection test.",
        },
        invocation(),
      ),
    ).resolves.toMatchObject({
      id: "recipient-free-draft",
      isDraft: true,
      to: [],
      cc: [],
      bcc: [],
    });
    expect(graphCalls).toHaveLength(1);
    expect(graphCalls[0]?.url).toBe("https://graph.microsoft.com/v1.0/me/messages");
    expect(graphCalls[0]?.init?.method).toBe("POST");
    expect(JSON.parse(String(graphCalls[0]?.init?.body))).toEqual({
      subject: "[TritonAI QA] Connection check",
      body: { contentType: "text", content: "Unsent connection test." },
      toRecipients: [],
      ccRecipients: [],
      bccRecipients: [],
    });
  });

  it("rejects invalid or oversized draft recipients before a Graph write", async () => {
    const { graph, graphCalls } = replyGraph(() => {
      throw new Error("Invalid draft input must not reach Graph");
    });
    await authorize(graph, ["mail.draft.create"]);
    const tooMany = Array.from({ length: 26 }, (_, index) => `person${index}@example.edu`);
    for (const recipients of [
      {},
      { to: ["not-an-email"] },
      { to: tooMany },
      { to: [], cc: ["not-an-email"] },
      { to: [], bcc: ["not-an-email"] },
      { to: [], cc: tooMany },
      { to: [], bcc: tooMany },
      { to: [], send: true },
    ]) {
      await expect(
        graph.invoke(
          "microsoft365.mail.draft.create",
          { ...recipients, subject: "Review", body: "Unsent draft." },
          invocation(),
        ),
      ).rejects.toBeDefined();
    }
    expect(graphCalls).toEqual([]);
  });

  function replyGraph(
    respond: (call: {
      readonly url: string;
      readonly init?: RequestInit;
    }) => Response | Promise<Response>,
  ) {
    const graphCalls: Array<{ readonly url: string; readonly init?: RequestInit }> = [];
    const fetchImplementation = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/token")) return jsonResponse(tokenBody("offline_access Mail.ReadWrite"));
      graphCalls.push({ url, init });
      return respond({ url, init });
    }) as typeof fetch;
    return { graph: provider(memorySecrets().service, fetchImplementation), graphCalls };
  }

  function replyDraft(overrides: Record<string, unknown> = {}) {
    return {
      id: "reply/1",
      subject: "RE: Budget",
      toRecipients: [{ emailAddress: { name: "Sender", address: "sender@example.edu" } }],
      ccRecipients: [{ emailAddress: { address: "team@example.edu" } }],
      bccRecipients: [],
      isDraft: true,
      conversationId: "conversation-1",
      webLink: "https://outlook.office365.com/owa/?ItemID=reply-1",
      ...overrides,
    };
  }

  it("creates a reply draft in the original conversation, then writes escaped text above the quote", async () => {
    // Graph returns the whole quoted thread and ignores $select on these actions.
    const quoted = `<hr><div id="divRplyFwdMsg">From: Sender</div>${"x".repeat(2 * 1024 * 1024)}`;
    const { graph, graphCalls } = replyGraph(({ init }) =>
      init?.method === "PATCH"
        ? jsonResponse({ ...replyDraft(), body: JSON.parse(String(init.body)).body })
        : jsonResponse(
            replyDraft({
              body: {
                contentType: "html",
                content: `<html><body dir="ltr">${quoted}</body></html>`,
              },
            }),
            201,
          ),
    );
    await authorize(graph, ["mail.draft.create"]);

    const receipt = {
      id: "reply/1",
      subject: "RE: Budget",
      to: [{ name: "Sender", address: "sender@example.edu" }],
      cc: [{ name: null, address: "team@example.edu" }],
      bcc: [],
      recipientsTruncated: false,
      isDraft: true,
      webLink: "https://outlook.office365.com/owa/?ItemID=reply-1",
    };
    await expect(
      graph.invoke(
        "microsoft365.mail.draft.reply",
        {
          messageId: "message/1?x",
          body: `Thanks & see <b>notes</b>.\r\nSecond "line".\n\nIt's <script>x</script>\n  - item\tvalue  end`,
        },
        invocation(),
      ),
    ).resolves.toEqual(receipt);
    await expect(
      graph.invoke(
        "microsoft365.mail.draft.reply",
        { messageId: "message-1", body: "Agreed.", replyAll: true },
        invocation(),
      ),
    ).resolves.toEqual(receipt);
    await expect(
      graph.invoke(
        "microsoft365.mail.draft.reply",
        { messageId: "message-1", body: "Agreed.", replyAll: false },
        invocation(),
      ),
    ).resolves.toEqual(receipt);

    expect(graphCalls.map(({ url, init }) => [init?.method, url])).toEqual([
      ["POST", "https://graph.microsoft.com/v1.0/me/messages/message%2F1%3Fx/createReply"],
      ["PATCH", "https://graph.microsoft.com/v1.0/me/messages/reply%2F1"],
      ["POST", "https://graph.microsoft.com/v1.0/me/messages/message-1/createReplyAll"],
      ["PATCH", "https://graph.microsoft.com/v1.0/me/messages/reply%2F1"],
      ["POST", "https://graph.microsoft.com/v1.0/me/messages/message-1/createReply"],
      ["PATCH", "https://graph.microsoft.com/v1.0/me/messages/reply%2F1"],
    ]);
    expect(JSON.parse(String(graphCalls[0]?.init?.body))).toEqual({});
    expect(JSON.parse(String(graphCalls[1]?.init?.body))).toEqual({
      body: {
        contentType: "html",
        content:
          '<html><body dir="ltr"><div>Thanks &amp; see &lt;b&gt;notes&lt;/b&gt;.<br>Second &quot;line&quot;.<br><br>It&#39;s &lt;script&gt;x&lt;/script&gt;<br>&nbsp;&nbsp;- item&nbsp;&nbsp;&nbsp;&nbsp;value&nbsp;&nbsp;end</div><br>' +
          `${quoted}</body></html>`,
      },
    });
  });

  it("writes reply text above a plain-text or body-less quote", async () => {
    const created = [
      { contentType: "text", content: "> Original" },
      { contentType: "html", content: "<p>Original</p>" },
    ];
    const { graph, graphCalls } = replyGraph(({ init }) =>
      init?.method === "PATCH"
        ? jsonResponse(replyDraft())
        : jsonResponse(replyDraft({ body: created.shift() }), 201),
    );
    await authorize(graph, ["mail.draft.create"]);

    for (let index = 0; index < 2; index += 1) {
      await graph.invoke(
        "microsoft365.mail.draft.reply",
        { messageId: "message-1", body: "Thanks\nDavid" },
        invocation(),
      );
    }
    expect(JSON.parse(String(graphCalls[1]?.init?.body))).toEqual({
      body: { contentType: "text", content: "Thanks\nDavid\r\n\r\n> Original" },
    });
    expect(JSON.parse(String(graphCalls[3]?.init?.body))).toEqual({
      body: { contentType: "html", content: "<div>Thanks<br>David</div><br><p>Original</p>" },
    });
  });

  it("keeps a reply-all receipt usable when the draft has many recipients", async () => {
    const addresses = (count: number, domain: string) =>
      Array.from({ length: count }, (_, index) => ({
        emailAddress: { address: `person${index}@${domain}` },
      }));
    const draft = replyDraft({
      toRecipients: addresses(2, "example.edu"),
      ccRecipients: addresses(120, "example.org"),
      body: { contentType: "html", content: "<body>Original</body>" },
    });
    const { graph } = replyGraph(({ init }) =>
      jsonResponse(draft, init?.method === "PATCH" ? 200 : 201),
    );
    await authorize(graph, ["mail.draft.create"]);

    const receipt = await graph.invoke(
      "microsoft365.mail.draft.reply",
      { messageId: "message-1", body: "Thanks, all.", replyAll: true },
      invocation(),
    );
    expect(receipt).toMatchObject({ id: "reply/1", recipientsTruncated: true, isDraft: true });
    expect((receipt as { readonly to: unknown[] }).to).toHaveLength(2);
    expect((receipt as { readonly cc: unknown[] }).cc).toHaveLength(50);
  });

  it("reports the existing reply draft when the reply text cannot be added", async () => {
    const cases: Array<{
      readonly created: Response;
      readonly updated?: Response;
      readonly calls: number;
    }> = [
      {
        created: jsonResponse(replyDraft({ body: { content: "x".repeat(4 * 1024 * 1024) } }), 201),
        calls: 1,
      },
      { created: jsonResponse(replyDraft(), 201), calls: 1 },
      {
        created: jsonResponse(
          replyDraft({ body: { contentType: "html", content: "<p>x</p>" } }),
          201,
        ),
        updated: jsonResponse({ error: { code: "ErrorItemNotFound" } }, 404),
        calls: 2,
      },
      {
        created: jsonResponse(
          replyDraft({ body: { contentType: "html", content: "<p>x</p>" } }),
          201,
        ),
        updated: new Response("upstream", { status: 503 }),
        calls: 2,
      },
    ];
    for (const testCase of cases) {
      const { graph, graphCalls } = replyGraph(({ init }) =>
        init?.method === "PATCH" ? (testCase.updated as Response) : testCase.created,
      );
      await authorize(graph, ["mail.draft.create"]);

      await expect(
        graph.invoke(
          "microsoft365.mail.draft.reply",
          { messageId: "message-1", body: "Thanks" },
          invocation(),
        ),
      ).rejects.toThrow(/created the reply draft, but .*Check Outlook Drafts before trying again/u);
      expect(graphCalls).toHaveLength(testCase.calls);
    }
  });

  it("separates refused reply drafts from ones that may exist", async () => {
    const created = [
      jsonResponse(
        { error: { code: "ErrorItemNotFound", message: "No message for ana@ucsd.edu: Budget" } },
        404,
      ),
      new Response("upstream", { status: 503 }),
      new Response("{not json", { status: 201, headers: { "content-type": "application/json" } }),
    ];
    const { graph, graphCalls } = replyGraph(() => created.shift() as Response);
    await authorize(graph, ["mail.draft.create"]);
    const reply = () =>
      graph.invoke(
        "microsoft365.mail.draft.reply",
        { messageId: "message-1", body: "Thanks" },
        invocation(),
      );

    await expect(reply()).rejects.toMatchObject({
      message: "The requested Microsoft 365 item was not found. (Graph: ErrorItemNotFound)",
      unchanged: true,
    });
    for (let index = 0; index < 2; index += 1) {
      await expect(reply()).rejects.toMatchObject({
        message: expect.stringMatching(/may have created the reply draft.*Check Outlook Drafts/u),
        unchanged: false,
      });
    }
    expect(graphCalls).toHaveLength(3);
  });

  it("rejects reply drafts that are not unsent drafts or carry other fields", async () => {
    const { graph, graphCalls } = replyGraph(() =>
      jsonResponse({ id: "reply-1", isDraft: false }, 201),
    );
    await authorize(graph, ["mail.draft.create"]);

    for (const input of [
      { messageId: "", body: "x" },
      { messageId: "message-1", body: "" },
      { messageId: "message-1", body: "x".repeat(50_001) },
      { messageId: "message-1", body: "x", replyAll: "yes" },
      { messageId: "message-1", body: "x", send: true },
      { messageId: "message-1", body: "x", to: ["person@example.edu"] },
      { messageId: "message-1", body: "x", attachments: [] },
    ]) {
      await expect(
        graph.invoke("microsoft365.mail.draft.reply", input, invocation()),
      ).rejects.toBeDefined();
    }
    expect(graphCalls).toHaveLength(0);
    await expect(
      graph.invoke(
        "microsoft365.mail.draft.reply",
        { messageId: "message-1", body: "x" },
        invocation(),
      ),
    ).rejects.toThrow(/unsent mail draft/u);
    expect(graphCalls).toHaveLength(1);
  });

  it("lists and creates mail folders, then moves or archives an exact message", async () => {
    const secrets = memorySecrets();
    const graphCalls: Array<{ readonly url: string; readonly init?: RequestInit }> = [];
    const fetchImplementation = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/token")) {
        return jsonResponse(tokenBody("offline_access Mail.Read Mail.ReadWrite"));
      }
      graphCalls.push({ url, init });
      if (url.includes("/mailFolders/deleteditems?")) {
        return jsonResponse({ id: "deleted-items-folder-id" });
      }
      if (url.includes("/mailFolders/recoverableitemsdeletions?")) {
        return jsonResponse({ id: "recoverable-items-deletions-folder-id" });
      }
      if (url.includes("/mailFolders/parent%2Fid%3Ffixture?")) {
        return jsonResponse({ id: "parent/id?fixture", parentFolderId: null });
      }
      if (url.includes("/mailFolders/msgfolderroot?")) {
        return jsonResponse({ id: "mailbox-root-id" });
      }
      // Graph's real shape: the mailbox root points at a hidden, self-parented store root.
      if (url.includes("/mailFolders/archive?")) {
        return jsonResponse({ id: "opaque-archive-id", parentFolderId: "mailbox-root-id" });
      }
      if (url.includes("/mailFolders/mailbox-root-id?")) {
        return jsonResponse({ id: "mailbox-root-id", parentFolderId: "store-root-id" });
      }
      if (url.includes("/mailFolders/store-root-id?")) {
        return jsonResponse({ id: "store-root-id", parentFolderId: "store-root-id" });
      }
      if (init?.method !== "POST") {
        return jsonResponse({
          value: [{ id: "folder/id?fixture", displayName: "Receipts", totalItemCount: 4 }],
        });
      }
      if (url.endsWith("/move")) {
        return jsonResponse(
          {
            id: "moved-message-id",
            parentFolderId: "archive",
            subject: "Receipt",
            body: { contentType: "text", content: "private message body" },
          },
          201,
        );
      }
      return jsonResponse(
        {
          id: url.endsWith("/childFolders") ? "child-folder-id" : "root-folder-id",
          displayName: JSON.parse(String(init.body)).displayName,
        },
        201,
      );
    }) as typeof fetch;
    const graph = provider(secrets.service, fetchImplementation);
    await authorize(graph, ["mail.read", "mail.organize"]);

    await expect(graph.invoke("microsoft365.mail.folders.list", { limit: 5 })).resolves.toEqual({
      mailbox: UNKNOWN_MAILBOX,
      items: [{ id: "folder/id?fixture", displayName: "Receipts", totalItemCount: 4 }],
      hasMore: false,
    });
    await expect(
      graph.invoke("microsoft365.mail.folders.list", {
        parentFolderId: "parent/id?fixture",
        limit: 2,
      }),
    ).resolves.toEqual({
      mailbox: UNKNOWN_MAILBOX,
      items: [{ id: "folder/id?fixture", displayName: "Receipts", totalItemCount: 4 }],
      hasMore: false,
    });
    await expect(
      graph.invoke(
        "microsoft365.mail.folder.create",
        { displayName: "  Receipts  " },
        invocation(),
      ),
    ).resolves.toEqual({
      id: "root-folder-id",
      displayName: "Receipts",
      parentFolderId: null,
    });
    await expect(
      graph.invoke(
        "microsoft365.mail.folder.create",
        { displayName: "Child", parentFolderId: "parent/id?fixture" },
        invocation(),
      ),
    ).resolves.toEqual({
      id: "child-folder-id",
      displayName: "Child",
      parentFolderId: null,
    });
    await expect(
      graph.invoke(
        "microsoft365.mail.message.move",
        { messageId: "message/id?fixture", destinationFolderId: "  archive  " },
        invocation(),
      ),
    ).resolves.toEqual({
      id: "moved-message-id",
      parentFolderId: "archive",
    });

    expect(graphCalls[0]?.url).toBe(
      "https://graph.microsoft.com/v1.0/me/mailFolders?%24top=5&%24select=id%2CdisplayName%2CparentFolderId%2CchildFolderCount%2CtotalItemCount%2CunreadItemCount%2CisHidden&includeHiddenFolders=true",
    );
    expect(graphCalls[1]?.url).toBe(
      "https://graph.microsoft.com/v1.0/me/mailFolders/parent%2Fid%3Ffixture/childFolders?%24top=2&%24select=id%2CdisplayName%2CparentFolderId%2CchildFolderCount%2CtotalItemCount%2CunreadItemCount%2CisHidden&includeHiddenFolders=true",
    );
    expect(graphCalls[2]?.url).toBe("https://graph.microsoft.com/v1.0/me/mailFolders");
    expect(JSON.parse(String(graphCalls[2]?.init?.body))).toEqual({ displayName: "Receipts" });
    expect(graphCalls[3]?.url).toBe(
      "https://graph.microsoft.com/v1.0/me/mailFolders/deleteditems?%24select=id",
    );
    expect(graphCalls[4]?.url).toBe(
      "https://graph.microsoft.com/v1.0/me/mailFolders/recoverableitemsdeletions?%24select=id",
    );
    expect(graphCalls[5]?.url).toBe(
      "https://graph.microsoft.com/v1.0/me/mailFolders/msgfolderroot?%24select=id",
    );
    expect(graphCalls[6]?.url).toBe(
      "https://graph.microsoft.com/v1.0/me/mailFolders/parent%2Fid%3Ffixture?%24select=id%2CparentFolderId",
    );
    expect(graphCalls[7]?.url).toBe(
      "https://graph.microsoft.com/v1.0/me/mailFolders/parent%2Fid%3Ffixture/childFolders",
    );
    expect(graphCalls[8]?.url).toBe(
      "https://graph.microsoft.com/v1.0/me/mailFolders/deleteditems?%24select=id",
    );
    expect(graphCalls[9]?.url).toBe(
      "https://graph.microsoft.com/v1.0/me/mailFolders/recoverableitemsdeletions?%24select=id",
    );
    expect(graphCalls[10]?.url).toBe(
      "https://graph.microsoft.com/v1.0/me/mailFolders/msgfolderroot?%24select=id",
    );
    expect(graphCalls[11]?.url).toBe(
      "https://graph.microsoft.com/v1.0/me/mailFolders/archive?%24select=id%2CparentFolderId",
    );
    expect(graphCalls[12]?.url).toBe(
      "https://graph.microsoft.com/v1.0/me/mailFolders/mailbox-root-id?%24select=id%2CparentFolderId",
    );
    expect(graphCalls[13]?.url).toBe(
      "https://graph.microsoft.com/v1.0/me/messages/message%2Fid%3Ffixture/move",
    );
    expect(JSON.parse(String(graphCalls[13]?.init?.body))).toEqual({ destinationId: "archive" });
  });

  it("rejects opaque deletion-folder IDs before moving a message", async () => {
    const secrets = memorySecrets();
    const graphCalls: Array<{ readonly url: string; readonly init?: RequestInit }> = [];
    const fetchImplementation = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/token")) {
        return jsonResponse(tokenBody("offline_access Mail.ReadWrite"));
      }
      graphCalls.push({ url, init });
      if (url.includes("/mailFolders/deleteditems?")) {
        return jsonResponse({ id: "opaque-deleted-items-id" });
      }
      if (url.includes("/mailFolders/recoverableitemsdeletions?")) {
        return jsonResponse({ id: "opaque-recoverable-items-id" });
      }
      return jsonResponse({ id: "unexpected-move", parentFolderId: "unexpected" }, 201);
    }) as typeof fetch;
    const graph = provider(secrets.service, fetchImplementation);
    await authorize(graph, ["mail.organize"]);

    for (const destinationFolderId of ["opaque-deleted-items-id", "opaque-recoverable-items-id"]) {
      await expect(
        graph.invoke(
          "microsoft365.mail.message.move",
          { messageId: "message-1", destinationFolderId },
          invocation(),
        ),
      ).rejects.toThrow(/deletion folder/u);
    }

    expect(graphCalls.filter(({ init }) => init?.method === "POST")).toHaveLength(0);
  });

  it("rejects deletion-folder descendants for folder creation and message moves", async () => {
    const secrets = memorySecrets();
    const graphCalls: Array<{ readonly url: string; readonly init?: RequestInit }> = [];
    const fetchImplementation = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/token")) {
        return jsonResponse(tokenBody("offline_access Mail.ReadWrite"));
      }
      graphCalls.push({ url, init });
      if (url.includes("/mailFolders/deleteditems?")) {
        return jsonResponse({ id: "opaque-deleted-items-id" });
      }
      if (url.includes("/mailFolders/recoverableitemsdeletions?")) {
        return jsonResponse({ id: "opaque-recoverable-items-id" });
      }
      if (url.includes("/mailFolders/child-folder?")) {
        return jsonResponse({ id: "child-folder", parentFolderId: "nested-folder" });
      }
      if (url.includes("/mailFolders/nested-folder?")) {
        return jsonResponse({
          id: "nested-folder",
          parentFolderId: "opaque-deleted-items-id",
        });
      }
      return jsonResponse({ id: "unexpected-write" }, 201);
    }) as typeof fetch;
    const graph = provider(secrets.service, fetchImplementation);
    await authorize(graph, ["mail.organize"]);

    await expect(
      graph.invoke(
        "microsoft365.mail.folder.create",
        { displayName: "Unsafe", parentFolderId: "child-folder" },
        invocation(),
      ),
    ).rejects.toThrow(/deletion folder/u);
    await expect(
      graph.invoke(
        "microsoft365.mail.message.move",
        { messageId: "message-1", destinationFolderId: "child-folder" },
        invocation(),
      ),
    ).rejects.toThrow(/deletion folder/u);

    expect(graphCalls.filter(({ init }) => init?.method === "POST")).toHaveLength(0);
  });

  it("requires Harness commit admission before a valid external write", async () => {
    const secrets = memorySecrets();
    let graphCalls = 0;
    const fetchImplementation = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/token")) return jsonResponse(tokenBody("offline_access Mail.ReadWrite"));
      graphCalls += 1;
      return jsonResponse({ id: "draft-1", isDraft: true }, 201);
    }) as typeof fetch;
    const graph = provider(secrets.service, fetchImplementation);
    await authorize(graph, ["mail.draft.create"]);

    await expect(
      graph.invoke("microsoft365.mail.draft.create", {
        to: ["person@example.edu"],
        subject: "Review",
        body: "Please review this draft.",
      }),
    ).rejects.toThrow(/commit admission/u);
    expect(graphCalls).toBe(0);
  });

  it("does not write to Graph when disconnect revokes access during commit admission", async () => {
    const writeCases = [
      {
        capability: "mail.draft.create",
        toolName: "microsoft365.mail.draft.create",
        input: {
          to: ["person@example.edu"],
          subject: "Review",
          body: "Please review this draft.",
        },
      },
      {
        capability: "mail.draft.create",
        toolName: "microsoft365.mail.draft.reply",
        input: { messageId: "message-1", body: "Thanks", replyAll: true },
      },
      {
        capability: "mail.organize",
        toolName: "microsoft365.mail.folder.create",
        input: { displayName: "Receipts" },
      },
      {
        capability: "mail.organize",
        toolName: "microsoft365.mail.message.move",
        input: { messageId: "message-1", destinationFolderId: "archive" },
      },
      {
        capability: "calendar.write",
        toolName: "microsoft365.calendar.event.create",
        input: {
          subject: "Planning",
          start: "2026-07-20T09:00:00-07:00",
          end: "2026-07-20T10:00:00-07:00",
        },
      },
      {
        capability: "calendar.write",
        toolName: "microsoft365.calendar.event.update",
        input: { eventId: "event-1", subject: "Updated planning" },
      },
      {
        capability: "chat.write",
        toolName: "microsoft365.chat.message.send",
        input: { chatId: "chat-1", body: "Hello" },
      },
    ] as const;

    for (const writeCase of writeCases) {
      const secrets = memorySecrets();
      let graphCalls = 0;
      const fetchImplementation = (async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/token")) {
          return jsonResponse(
            tokenBody("offline_access Mail.ReadWrite Calendars.ReadWrite Chat.ReadWrite"),
          );
        }
        graphCalls += 1;
        return jsonResponse({ id: "unexpected-write" }, 201);
      }) as typeof fetch;
      const graph = provider(secrets.service, fetchImplementation);
      await authorize(graph, [writeCase.capability]);

      let markAdmissionStarted!: () => void;
      let releaseAdmission!: () => void;
      const admissionStarted = new Promise<void>((resolve) => {
        markAdmissionStarted = resolve;
      });
      const admissionGate = new Promise<void>((resolve) => {
        releaseAdmission = resolve;
      });
      const controller = new AbortController();
      const context: IntegrationInvocationContext = {
        signal: controller.signal,
        writeApproved: true,
        beginCommit: vi.fn(async () => {
          markAdmissionStarted();
          await admissionGate;
          return controller.signal;
        }),
      };

      const pendingWrite = graph.invoke(writeCase.toolName, writeCase.input, context);
      await admissionStarted;
      await graph.disconnect(lifecycle());
      releaseAdmission();

      await expect(pendingWrite).rejects.toThrow(/revoked/u);
      expect(graphCalls).toBe(0);
    }
  });

  it("creates and edits calendar events only through fixed event endpoints", async () => {
    const secrets = memorySecrets();
    const graphCalls: Array<{ readonly url: string; readonly init?: RequestInit }> = [];
    const response = {
      id: "event/id?fixture",
      subject: "Planning",
      start: { dateTime: "2026-07-20T16:00:00.0000000", timeZone: "UTC" },
      end: { dateTime: "2026-07-20T17:00:00.0000000", timeZone: "UTC" },
      location: { displayName: "Online" },
      attendees: Array.from({ length: 51 }, (_, index) => ({
        emailAddress: { name: "Person", address: "person@example.edu" },
        type: "required",
        fixtureIndex: index,
      })),
      webLink: "https://outlook.office.com/calendar/event",
      fixtureProperty: { preserved: true },
    };
    const fetchImplementation = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/token"))
        return jsonResponse(tokenBody("offline_access Calendars.ReadWrite"));
      graphCalls.push({ url, init });
      return jsonResponse(response, init?.method === "POST" ? 201 : 200);
    }) as typeof fetch;
    const graph = provider(secrets.service, fetchImplementation);
    await authorize(graph, ["calendar.write"]);

    const created = await graph.invoke(
      "microsoft365.calendar.event.create",
      {
        subject: "Planning",
        start: "2026-07-20T09:00:00-07:00",
        end: "2026-07-20T10:00:00-07:00",
        location: "Online",
        body: "Agenda",
        attendees: [{ address: "person@example.edu", name: "Person", type: "optional" }],
      },
      invocation(),
    );
    const projectedEvent = {
      id: "event/id?fixture",
      subject: "Planning",
      start: { dateTime: "2026-07-20T16:00:00.0000000", timeZone: "UTC" },
      end: { dateTime: "2026-07-20T17:00:00.0000000", timeZone: "UTC" },
      location: "Online",
      responseStatus: null,
      attendees: Array.from({ length: 51 }, () => ({
        emailAddress: { name: "Person", address: "person@example.edu" },
        type: "required",
        response: null,
      })),
      webLink: "https://outlook.office.com/calendar/event",
    };
    expect(created).toEqual(projectedEvent);
    expect((created as { attendees: ReadonlyArray<unknown> }).attendees).toHaveLength(51);
    await expect(
      graph.invoke(
        "microsoft365.calendar.event.update",
        {
          eventId: "event/id?fixture",
          subject: "Updated planning",
          location: "Room 1",
        },
        invocation(),
      ),
    ).resolves.toEqual(projectedEvent);

    expect(graphCalls.map(({ init }) => init?.method)).toEqual(["POST", "PATCH"]);
    expect(graphCalls[0]?.url).toBe("https://graph.microsoft.com/v1.0/me/events");
    expect(graphCalls[1]?.url).toBe(
      "https://graph.microsoft.com/v1.0/me/events/event%2Fid%3Ffixture",
    );
    expect(JSON.parse(String(graphCalls[0]?.init?.body))).toMatchObject({
      subject: "Planning",
      start: { dateTime: "2026-07-20T16:00:00.000", timeZone: "UTC" },
      end: { dateTime: "2026-07-20T17:00:00.000", timeZone: "UTC" },
      body: { contentType: "text", content: "Agenda" },
      attendees: [
        {
          emailAddress: { address: "person@example.edu", name: "Person" },
          type: "optional",
        },
      ],
    });
    expect(JSON.parse(String(graphCalls[1]?.init?.body))).toEqual({
      subject: "Updated planning",
      location: { displayName: "Room 1" },
    });
  });

  it("lists chats, reads bounded history, and sends plain text to an existing chat", async () => {
    const secrets = memorySecrets();
    const graphCalls: Array<{ readonly url: string; readonly init?: RequestInit }> = [];
    const message = {
      id: "message-1",
      createdDateTime: "2026-07-16T12:00:00Z",
      lastModifiedDateTime: null,
      from: { user: { id: "user-1", displayName: "Person" } },
      body: { contentType: "text", content: "Hello" },
      webUrl: "https://teams.microsoft.com/message-1",
      attachments: [{ id: "attachment-1" }],
      mentions: [{ id: 0, mentionText: "Person" }],
      fixtureProperty: { preserved: true },
    };
    const fetchImplementation = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/token"))
        return jsonResponse(tokenBody("offline_access Chat.Read Chat.ReadWrite"));
      graphCalls.push({ url, init });
      if (url.includes("/me/chats?")) {
        return jsonResponse({
          value: [
            {
              id: "chat/id?fixture",
              topic: "Project",
              chatType: "group",
              createdDateTime: "2026-07-01T00:00:00Z",
              lastUpdatedDateTime: "2026-07-16T12:00:00Z",
              webUrl: "https://teams.microsoft.com/chat",
              fixtureProperty: { preserved: true },
            },
          ],
          "@odata.nextLink": "https://graph.microsoft.com/v1.0/ignored-chat-page",
        });
      }
      return init?.method === "POST"
        ? jsonResponse(message, 201)
        : jsonResponse({
            value: [message],
            "@odata.nextLink":
              "https://graph.microsoft.com/v1.0/chats/chat%2Fid%3Ffixture/messages?$top=5&$skiptoken=fixture",
          });
    }) as typeof fetch;
    const graph = provider(secrets.service, fetchImplementation);
    await authorize(graph, ["chat.read", "chat.write"]);

    await expect(graph.invoke("microsoft365.chat.list", { limit: 5 })).resolves.toEqual({
      chats: [
        {
          id: "chat/id?fixture",
          topic: "Project",
          chatType: "group",
          createdDateTime: "2026-07-01T00:00:00Z",
          lastUpdatedDateTime: "2026-07-16T12:00:00Z",
          webUrl: "https://teams.microsoft.com/chat",
        },
      ],
      hasMore: true,
    });
    const projectedMessage = {
      id: "message-1",
      createdDateTime: "2026-07-16T12:00:00Z",
      lastModifiedDateTime: null,
      from: { id: "user-1", displayName: "Person" },
      body: { contentType: "text", content: "Hello", truncated: false },
      webUrl: "https://teams.microsoft.com/message-1",
    };
    await expect(
      graph.invoke("microsoft365.chat.messages", { chatId: "chat/id?fixture", limit: 5 }),
    ).resolves.toEqual({
      messages: [projectedMessage],
      hasMore: true,
      nextCursor: expect.any(String),
    });
    await expect(
      graph.invoke(
        "microsoft365.chat.message.send",
        {
          chatId: "chat/id?fixture",
          body: "Hello",
        },
        invocation(),
      ),
    ).resolves.toEqual(projectedMessage);

    expect(graphCalls[0]?.url).not.toContain("%24select");
    expect(graphCalls[1]?.url).toContain("/chats/chat%2Fid%3Ffixture/messages?");
    expect(graphCalls[2]?.url).toBe(
      "https://graph.microsoft.com/v1.0/chats/chat%2Fid%3Ffixture/messages",
    );
    expect(graphCalls[2]?.init?.method).toBe("POST");
    expect(JSON.parse(String(graphCalls[2]?.init?.body))).toEqual({
      body: { contentType: "text", content: "Hello" },
    });
  });

  it("projects content-less chat messages as null bodies in collections and exact results", async () => {
    const secrets = memorySecrets();
    const deletedMessage = {
      id: "message-deleted",
      createdDateTime: "2026-07-16T12:00:00Z",
      lastModifiedDateTime: "2026-07-16T12:01:00Z",
      from: null,
      body: null,
      webUrl: null,
      deletedDateTime: "2026-07-16T12:02:00Z",
    };
    const systemMessage = {
      id: "message-system",
      createdDateTime: "2026-07-16T12:03:00Z",
      lastModifiedDateTime: null,
      from: null,
      webUrl: null,
      messageType: "systemEventMessage",
      eventDetail: { fixtureProperty: true },
    };
    const nullContentMessage = {
      id: "message-null-content",
      createdDateTime: "2026-07-16T12:04:00Z",
      lastModifiedDateTime: null,
      from: { application: { id: "application-1", displayName: "Application" } },
      body: { contentType: "text", content: null, fixtureProperty: true },
      webUrl: null,
    };
    const fetchImplementation = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/token")) {
        return jsonResponse(tokenBody("offline_access Chat.Read Chat.ReadWrite"));
      }
      return init?.method === "POST"
        ? jsonResponse(nullContentMessage, 201)
        : jsonResponse({ value: [deletedMessage, systemMessage, nullContentMessage] });
    }) as typeof fetch;
    const graph = provider(secrets.service, fetchImplementation);
    await authorize(graph, ["chat.read", "chat.write"]);

    const projectedDeletedMessage = {
      id: "message-deleted",
      createdDateTime: "2026-07-16T12:00:00Z",
      lastModifiedDateTime: "2026-07-16T12:01:00Z",
      from: null,
      body: null,
      webUrl: null,
    };
    const projectedSystemMessage = {
      id: "message-system",
      createdDateTime: "2026-07-16T12:03:00Z",
      lastModifiedDateTime: null,
      from: null,
      body: null,
      webUrl: null,
    };
    const projectedNullContentMessage = {
      id: "message-null-content",
      createdDateTime: "2026-07-16T12:04:00Z",
      lastModifiedDateTime: null,
      from: null,
      body: null,
      webUrl: null,
    };
    await expect(
      graph.invoke("microsoft365.chat.messages", { chatId: "chat-1", limit: 3 }),
    ).resolves.toEqual({
      messages: [projectedDeletedMessage, projectedSystemMessage, projectedNullContentMessage],
      hasMore: false,
      nextCursor: null,
    });
    await expect(
      graph.invoke(
        "microsoft365.chat.message.send",
        { chatId: "chat-1", body: "Fixture" },
        invocation(),
      ),
    ).resolves.toEqual(projectedNullContentMessage);
  });

  it("preserves empty optional fields in projected responses", async () => {
    const secrets = memorySecrets();
    const fetchImplementation = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/token")) return jsonResponse(tokenBody("offline_access Calendars.Read"));
      return jsonResponse({
        value: [
          {
            id: "event-empty-fields",
            subject: "",
            start: { dateTime: "2026-07-15T09:00:00", timeZone: "UTC" },
            end: { dateTime: "2026-07-15T10:00:00", timeZone: "UTC" },
            location: { displayName: "" },
            organizer: { emailAddress: { name: "", address: "" } },
            bodyPreview: "",
            hasAttachments: false,
          },
        ],
      });
    }) as typeof fetch;
    const graph = provider(secrets.service, fetchImplementation);
    await authorize(graph, ["calendar.read"]);
    await expect(
      graph.invoke("microsoft365.calendar.events", {
        start: "2026-07-15T00:00:00Z",
        end: "2026-07-16T00:00:00Z",
      }),
    ).resolves.toEqual({
      events: [
        {
          id: "event-empty-fields",
          subject: "",
          start: { dateTime: "2026-07-15T09:00:00", timeZone: "UTC" },
          end: { dateTime: "2026-07-15T10:00:00", timeZone: "UTC" },
          location: "",
          organizer: { name: "", address: "" },
          responseStatus: null,
          preview: "",
          previewIsPartial: true,
          hasAttachments: false,
        },
      ],
      hasMore: false,
    });
  });

  it("allowlists projected URL hosts and rechecks bounds after canonical serialization", async () => {
    const secrets = memorySecrets();
    let webLink = "https://example.invalid/calendar";
    const fetchImplementation = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/token")) return jsonResponse(tokenBody("offline_access Calendars.Read"));
      return jsonResponse({
        id: "event-1",
        subject: "Review",
        start: { dateTime: "2026-07-15T09:00:00", timeZone: "UTC" },
        end: { dateTime: "2026-07-15T10:00:00", timeZone: "UTC" },
        location: null,
        attendees: [],
        webLink,
      });
    }) as typeof fetch;
    const graph = provider(secrets.service, fetchImplementation);
    await authorize(graph, ["calendar.read"]);

    await expect(
      graph.invoke("microsoft365.calendar.event.get", { eventId: "event-1" }),
    ).rejects.toThrow(/invalid response/u);
    webLink = `https://outlook.office.com/${"é".repeat(500)}`;
    await expect(
      graph.invoke("microsoft365.calendar.event.get", { eventId: "event-1" }),
    ).rejects.toThrow(/invalid response/u);
  });

  it("rejects malformed, extra, NaN, overlong, and out-of-range tool input before Graph", async () => {
    const secrets = memorySecrets();
    let graphCalls = 0;
    const fetchImplementation = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/token"))
        return jsonResponse(tokenBody("offline_access Mail.Read Calendars.Read"));
      graphCalls += 1;
      return jsonResponse({ value: [] });
    }) as typeof fetch;
    const graph = provider(secrets.service, fetchImplementation);
    await authorize(graph, ["mail.read", "calendar.read"]);
    for (const input of [
      null,
      [],
      { extra: true },
      { limit: Number.NaN },
      { query: "x".repeat(201) },
    ]) {
      await expect(graph.invoke("microsoft365.mail.search", input)).rejects.toBeDefined();
    }
    for (const input of [
      null,
      { messageId: "" },
      { messageId: "x".repeat(513) },
      { messageId: "message-1", extra: true },
    ]) {
      await expect(graph.invoke("microsoft365.mail.get", input)).rejects.toBeDefined();
    }
    for (const input of [
      null,
      { limit: 0 },
      { limit: 101 },
      { parentFolderId: "" },
      { parentFolderId: "folder-1", extra: true },
    ]) {
      await expect(graph.invoke("microsoft365.mail.folders.list", input)).rejects.toBeDefined();
    }
    for (const input of [null, { eventId: "" }, { eventId: "x".repeat(513), extra: true }]) {
      await expect(graph.invoke("microsoft365.calendar.event.get", input)).rejects.toBeDefined();
    }
    for (const [tool, input] of [
      ["microsoft365.mail.attachments.list", { messageId: "", limit: 1 }],
      ["microsoft365.mail.attachments.list", { messageId: "message-1", limit: 51 }],
      [
        "microsoft365.mail.attachment.get",
        { messageId: "message-1", attachmentId: "", extra: true },
      ],
      ["microsoft365.calendar.event.attachments.list", { eventId: "", limit: 1 }],
      ["microsoft365.calendar.event.attachments.list", { eventId: "event-1", limit: 51 }],
      ["microsoft365.calendar.event.attachment.get", { eventId: "event-1", attachmentId: "" }],
    ] as const) {
      await expect(graph.invoke(tool, input)).rejects.toBeDefined();
    }
    for (const input of [
      { start: "not-a-date", end: "2026-07-16T00:00:00Z" },
      { start: "2026-07-15T00:00:00", end: "2026-07-16T00:00:00Z" },
      { start: "2026-02-31T00:00:00Z", end: "2026-03-02T00:00:00Z" },
      { start: "2026-07-16T00:00:00Z", end: "2026-07-15T00:00:00Z" },
      { start: "2026-01-01T00:00:00Z", end: "2026-03-01T00:00:00Z" },
    ]) {
      await expect(graph.invoke("microsoft365.calendar.events", input)).rejects.toBeDefined();
    }
    expect(graphCalls).toBe(0);
  });

  it("rejects unsafe write input before Graph", async () => {
    const secrets = memorySecrets();
    let graphCalls = 0;
    const fetchImplementation = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/token")) {
        return jsonResponse(
          tokenBody("offline_access Mail.ReadWrite Calendars.ReadWrite Chat.Read Chat.ReadWrite"),
        );
      }
      graphCalls += 1;
      return jsonResponse({});
    }) as typeof fetch;
    const graph = provider(secrets.service, fetchImplementation);
    await authorize(graph, [
      "mail.draft.create",
      "mail.organize",
      "calendar.write",
      "chat.read",
      "chat.write",
    ]);

    for (const input of [
      { to: ["not-an-email"], subject: "x", body: "x" },
      { to: ["person@example.edu"], subject: "x", body: "" },
      { to: ["person@example.edu"], subject: "x".repeat(256), body: "x" },
      { to: ["person@example.edu"], subject: "x", body: "x", send: true },
      {
        to: ["person@example.edu"],
        subject: "x",
        body: "x",
        attachments: [{ name: "bad.txt", contentBytes: "not base64" }],
      },
      {
        to: ["person@example.edu"],
        subject: "x",
        body: "x",
        attachments: [{ name: "", contentBytes: "eA==" }],
      },
      {
        to: ["person@example.edu"],
        subject: "x",
        body: "x",
        attachments: [{ name: "x.txt", contentBytes: "eA==", path: "/tmp/x.txt" }],
      },
      {
        to: ["person@example.edu"],
        subject: "x",
        body: "x",
        attachments: [{ name: "x.png", contentBytes: "eA==", isInline: true }],
      },
    ]) {
      await expect(graph.invoke("microsoft365.mail.draft.create", input)).rejects.toBeDefined();
    }
    for (const [tool, input] of [
      ["microsoft365.mail.folder.create", { displayName: "   " }],
      ["microsoft365.mail.folder.create", { displayName: "x".repeat(256) }],
      ["microsoft365.mail.folder.create", { displayName: "Receipts", extra: true }],
      ["microsoft365.mail.message.move", { messageId: "", destinationFolderId: "archive" }],
      ["microsoft365.mail.message.move", { messageId: "message-1", destinationFolderId: "" }],
      ["microsoft365.mail.message.move", { messageId: "message-1", destinationFolderId: "   " }],
      [
        "microsoft365.mail.message.move",
        { messageId: "message-1", destinationFolderId: "DeletedItems" },
      ],
      [
        "microsoft365.mail.message.move",
        { messageId: "message-1", destinationFolderId: " recoverableitemsdeletions " },
      ],
      [
        "microsoft365.mail.message.move",
        { messageId: "message-1", destinationFolderId: "archive", delete: true },
      ],
    ] as const) {
      await expect(graph.invoke(tool, input, invocation())).rejects.toBeDefined();
    }
    await expect(
      graph.invoke("microsoft365.mail.draft.create", {
        to: ["person@example.edu"],
        subject: "x",
        body: "x",
        attachments: [
          { name: "one.bin", contentBytes: "AAAA".repeat(525_000) },
          { name: "two.bin", contentBytes: "AAAA".repeat(525_000) },
        ],
      }),
    ).rejects.toThrow("encoded request must be at most 4 MB");
    for (const input of [
      { eventId: "event-1" },
      { eventId: "event-1", start: "2026-07-20T09:00:00Z" },
      { eventId: "event-1", body: "Do not replace online meeting bodies." },
      { eventId: "event-1", subject: "x".repeat(256) },
      {
        eventId: "event-1",
        start: "2026-07-20T10:00:00Z",
        end: "2026-07-20T09:00:00Z",
      },
      { eventId: "", subject: "Changed" },
    ]) {
      await expect(graph.invoke("microsoft365.calendar.event.update", input)).rejects.toBeDefined();
    }
    await expect(
      graph.invoke("microsoft365.calendar.event.create", {
        subject: "Role required",
        start: "2026-07-20T09:00:00Z",
        end: "2026-07-20T10:00:00Z",
        attendees: [{ address: "person@example.edu" }],
      }),
    ).rejects.toBeDefined();
    for (const [tool, input] of [
      ["microsoft365.chat.messages", { chatId: "", limit: 1 }],
      ["microsoft365.chat.messages", { chatId: "chat-1", limit: 51 }],
      ["microsoft365.chat.message.send", { chatId: "chat-1", body: "" }],
      ["microsoft365.chat.message.send", { chatId: "chat-1", body: "😀".repeat(8_000) }],
      ["microsoft365.chat.message.send", { chatId: "chat-1", body: "x", html: true }],
    ] as const) {
      await expect(graph.invoke(tool, input)).rejects.toBeDefined();
    }
    expect(graphCalls).toBe(0);
  });

  it("validates an explicit calendar start before deriving the default end", async () => {
    const secrets = memorySecrets();
    let graphCalls = 0;
    const fetchImplementation = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/token")) return jsonResponse(tokenBody("offline_access Calendars.Read"));
      graphCalls += 1;
      return jsonResponse({ value: [] });
    }) as typeof fetch;
    const graph = provider(secrets.service, fetchImplementation);
    await authorize(graph, ["calendar.read"]);

    await expect(
      graph.invoke("microsoft365.calendar.events", { start: "not-a-date" }),
    ).rejects.toThrow(/ISO 8601/u);
    expect(graphCalls).toBe(0);
  });

  it("rejects undeclared tools and capabilities without a network call", async () => {
    const secrets = memorySecrets();
    let graphCalls = 0;
    const fetchImplementation = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/token")) return jsonResponse(tokenBody("offline_access Mail.Read"));
      graphCalls += 1;
      return jsonResponse({ value: [] });
    }) as typeof fetch;
    const graph = provider(secrets.service, fetchImplementation);
    await authorize(graph);
    await expect(graph.invoke("microsoft365.generic.request", {})).rejects.toThrow(/Unsupported/u);
    await expect(graph.invoke("microsoft365.calendar.events", {})).rejects.toThrow(/not granted/u);
    await expect(
      graph.invoke("microsoft365.calendar.event.attachments.list", { eventId: "event-1" }),
    ).rejects.toThrow(/not granted/u);
    await expect(
      graph.invoke("microsoft365.mail.folder.create", { displayName: "Receipts" }, invocation()),
    ).rejects.toThrow(/not granted/u);
    await expect(
      graph.invoke(
        "microsoft365.mail.message.move",
        { messageId: "message-1", destinationFolderId: "archive" },
        invocation(),
      ),
    ).rejects.toThrow(/not granted/u);
    await expect(
      graph.invoke("microsoft365.mail.draft.create", {
        to: ["person@example.edu"],
        subject: "x",
        body: "x",
      }),
    ).rejects.toThrow(/not granted/u);
    await expect(
      graph.invoke("microsoft365.calendar.event.create", {
        subject: "x",
        start: "2026-07-20T09:00:00Z",
        end: "2026-07-20T10:00:00Z",
      }),
    ).rejects.toThrow(/not granted/u);
    await expect(graph.invoke("microsoft365.chat.list", {})).rejects.toThrow(/not granted/u);
    await expect(
      graph.invoke("microsoft365.chat.message.send", { chatId: "chat-1", body: "x" }),
    ).rejects.toThrow(/not granted/u);
    await expect(graph.invoke("microsoft365.files.list", {})).rejects.toThrow(/not granted/u);
    await expect(
      graph.invoke("microsoft365.files.content.get", { itemId: "item-1" }),
    ).rejects.toThrow(/not granted/u);
    await expect(
      graph.invoke("microsoft365.files.create", { name: "a.txt", content: "x" }, invocation()),
    ).rejects.toThrow(/not granted/u);
    await expect(
      graph.invoke("microsoft365.files.rename", { itemId: "item-1", name: "b" }, invocation()),
    ).rejects.toThrow(/not granted/u);
    expect(graphCalls).toBe(0);
  });

  it("keeps a usable bounded body without retaining the Graph message", async () => {
    const secrets = memorySecrets();
    const bodyContent = "x".repeat(50_001);
    const response = {
      id: "message-1",
      subject: "Future property",
      from: { emailAddress: { name: "Person", address: "person@example.edu" } },
      receivedDateTime: "2026-07-15T10:00:00Z",
      isRead: false,
      body: { contentType: "html", content: bodyContent },
      futureGraphProperty: { nested: [1, 2, 3] },
    };
    const fetchImplementation = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/token")) return jsonResponse(tokenBody("offline_access Mail.Read"));
      return jsonResponse(response);
    }) as typeof fetch;
    const graph = provider(secrets.service, fetchImplementation);
    await authorize(graph);

    const result = await graph.invoke("microsoft365.mail.get", { messageId: "message-1" });
    expect(result).toEqual({
      mailbox: UNKNOWN_MAILBOX,
      id: "message-1",
      subject: "Future property",
      from: { name: "Person", address: "person@example.edu" },
      receivedDateTime: "2026-07-15T10:00:00Z",
      isRead: false,
      flagStatus: null,
      body: {
        contentType: "html",
        content: bodyContent.slice(0, 50_000),
        truncated: true,
      },
    });
    expect(JSON.stringify(result)).not.toContain("futureGraphProperty");
  });

  it("truncates previews and bodies at whole UTF-8 boundaries", async () => {
    const secrets = memorySecrets();
    const previewContent = "😀".repeat(257);
    const bodyContent = `${"a".repeat(49_999)}😀tail`;
    const fetchImplementation = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/token")) return jsonResponse(tokenBody("offline_access Mail.Read"));
      if (url.includes("/me/mailFolders/inbox/messages?")) {
        return jsonResponse({
          value: [
            {
              id: "message-1",
              subject: "Unicode preview",
              from: null,
              receivedDateTime: "2026-07-15T10:00:00Z",
              isRead: false,
              bodyPreview: previewContent,
              hasAttachments: false,
            },
          ],
        });
      }
      return jsonResponse({
        id: "message-1",
        subject: "Unicode body",
        from: null,
        receivedDateTime: "2026-07-15T10:00:00Z",
        isRead: false,
        body: { contentType: "text", content: bodyContent },
      });
    }) as typeof fetch;
    const graph = provider(secrets.service, fetchImplementation);
    await authorize(graph);

    const search = (await graph.invoke("microsoft365.mail.search", {})) as {
      readonly messages: ReadonlyArray<{
        readonly preview: string;
        readonly previewIsPartial: boolean;
      }>;
    };
    expect(search.messages[0]?.preview).toBe("😀".repeat(255));
    expect(search.messages[0]?.previewIsPartial).toBe(true);
    expect(new TextEncoder().encode(search.messages[0]?.preview).byteLength).toBeLessThanOrEqual(
      1_024,
    );

    const message = (await graph.invoke("microsoft365.mail.get", {
      messageId: "message-1",
    })) as { readonly body: { readonly content: string; readonly truncated: boolean } };
    expect(message.body.content).toBe("a".repeat(49_999));
    expect(message.body.truncated).toBe(true);
    expect(new TextEncoder().encode(message.body.content).byteLength).toBeLessThanOrEqual(50_000);
    expect(message.body.content.at(-1)).toBe("a");
  });

  it("returns the leading chat messages that fit exactly within the serialized host budget", async () => {
    const secrets = memorySecrets();
    const resultBudget = 384 * 1_024;
    const rawMessage = (id: string, content: string) => ({
      id,
      createdDateTime: "2026-07-16T12:00:00Z",
      lastModifiedDateTime: null,
      from: null,
      body: { contentType: "text", content },
      webUrl: null,
    });
    const projectedMessage = (id: string, content: string) => ({
      id,
      createdDateTime: "2026-07-16T12:00:00Z",
      lastModifiedDateTime: null,
      from: null,
      body: { contentType: "text", content, truncated: false },
      webUrl: null,
    });
    const leadingRaw = Array.from({ length: 7 }, (_, index) =>
      rawMessage(`message-${index}`, "x".repeat(50_000)),
    );
    const leadingProjected = Array.from({ length: 7 }, (_, index) =>
      projectedMessage(`message-${index}`, "x".repeat(50_000)),
    );
    let boundaryContent = "x".repeat(30_000);
    const fetchImplementation = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/token")) return jsonResponse(tokenBody("offline_access Chat.Read"));
      return jsonResponse({
        value: [
          ...leadingRaw,
          rawMessage("message-boundary", boundaryContent),
          rawMessage("message-omitted", "x".repeat(50_000)),
        ],
      });
    }) as typeof fetch;
    const graph = provider(secrets.service, fetchImplementation);
    await authorize(graph, ["chat.read"]);
    // A probe read clipped at the same message yields the same resume cursor.
    const probe = (await graph.invoke("microsoft365.chat.messages", {
      chatId: "chat-1",
      limit: 9,
    })) as { readonly messages: ReadonlyArray<unknown>; readonly nextCursor: string };
    expect(probe.messages).toHaveLength(8);

    const emptyBoundary = projectedMessage("message-boundary", "");
    const emptyBoundaryBytes = new TextEncoder().encode(
      JSON.stringify({
        messages: [...leadingProjected, emptyBoundary],
        hasMore: true,
        nextCursor: probe.nextCursor,
      }),
    ).byteLength;
    const boundaryContentBytes = resultBudget - emptyBoundaryBytes;
    expect(boundaryContentBytes).toBeGreaterThan(0);
    expect(boundaryContentBytes).toBeLessThanOrEqual(50_000);
    boundaryContent = `${"😀".repeat(Math.floor(boundaryContentBytes / 4))}${"x".repeat(
      boundaryContentBytes % 4,
    )}`;
    expect(new TextEncoder().encode(boundaryContent).byteLength).toBe(boundaryContentBytes);
    const boundaryMessage = projectedMessage("message-boundary", boundaryContent);

    const result = await graph.invoke("microsoft365.chat.messages", {
      chatId: "chat-1",
      limit: 9,
    });
    expect(result).toEqual({
      messages: [...leadingProjected, boundaryMessage],
      hasMore: true,
      nextCursor: probe.nextCursor,
    });
    expect(new TextEncoder().encode(JSON.stringify(result)).byteLength).toBe(resultBudget);
    expect(JSON.stringify(result)).not.toContain("message-omitted");
  });

  it("continues chat history past a system-event page and a size-clipped page", async () => {
    const secrets = memorySecrets();
    const chatId = "19:group@thread.v2";
    const systemEvent = (id: string) => ({
      id,
      createdDateTime: "2026-07-16T12:00:00Z",
      lastModifiedDateTime: null,
      from: null,
      body: { contentType: "html", content: "<systemEventMessage/>" },
      webUrl: null,
      messageType: "systemEventMessage",
    });
    const large = (id: string) => ({
      id,
      createdDateTime: "2026-07-15T12:00:00Z",
      lastModifiedDateTime: null,
      from: null,
      body: { contentType: "text", content: "x".repeat(50_000) },
      webUrl: null,
    });
    const earlier = {
      id: "message-earlier",
      createdDateTime: "2026-07-01T09:30:00Z",
      lastModifiedDateTime: null,
      from: { user: { id: "user-1", displayName: "Person" } },
      body: { contentType: "text", content: "Earlier hello" },
      webUrl: null,
    };
    const graphUrls: Array<URL> = [];
    const fetchImplementation = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/token")) return jsonResponse(tokenBody("offline_access Chat.Read"));
      const request = new URL(url);
      graphUrls.push(request);
      return request.searchParams.get("$skiptoken") === "page-2"
        ? jsonResponse({
            value: [...Array.from({ length: 8 }, (_, index) => large(`large-${index}`)), earlier],
          })
        : jsonResponse({
            value: [systemEvent("system-1"), systemEvent("system-2"), systemEvent("system-3")],
            "@odata.nextLink": `https://graph.microsoft.com/v1.0/chats/${chatId}/messages?$top=10&$orderby=createdDateTime+desc&$skiptoken=page-2`,
          });
    }) as typeof fetch;
    const graph = provider(secrets.service, fetchImplementation);
    await authorize(graph, ["chat.read"]);
    type Page = {
      readonly messages: ReadonlyArray<{ readonly id: string }>;
      readonly hasMore: boolean;
      readonly nextCursor: string | null;
    };
    const read = async (input: Record<string, unknown>) =>
      (await graph.invoke("microsoft365.chat.messages", { chatId, ...input })) as Page;

    const first = await read({ limit: 10 });
    expect(first.messages.map((message) => message.id)).toEqual([
      "system-1",
      "system-2",
      "system-3",
    ]);
    expect(first.hasMore).toBe(true);
    await expect(
      graph.invoke("microsoft365.chat.messages", {
        chatId: "19:other@thread.v2",
        cursor: first.nextCursor,
      }),
    ).rejects.toThrow(/another chat/u);

    const clipped = await read({ cursor: first.nextCursor });
    expect(clipped.messages.map((message) => message.id)).toEqual(
      Array.from({ length: 7 }, (_, index) => `large-${index}`),
    );
    expect(clipped.hasMore).toBe(true);

    const last = await read({ cursor: clipped.nextCursor });
    expect(last.messages.map((message) => message.id)).toEqual(["large-7", "message-earlier"]);
    expect(last.messages[1]).toEqual({
      id: "message-earlier",
      createdDateTime: "2026-07-01T09:30:00Z",
      lastModifiedDateTime: null,
      from: { id: "user-1", displayName: "Person" },
      body: { contentType: "text", content: "Earlier hello", truncated: false },
      webUrl: null,
    });
    expect(last).toMatchObject({ hasMore: false, nextCursor: null });
    expect(graphUrls.map((url) => [url.origin, url.pathname])).toEqual(
      Array(3).fill(["https://graph.microsoft.com", "/v1.0/chats/19%3Agroup%40thread.v2/messages"]),
    );
  });

  it("rejects malformed continuation metadata and attachment content", async () => {
    const secrets = memorySecrets();
    let remoteResponse: unknown = { value: [] };
    const fetchImplementation = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/token")) return jsonResponse(tokenBody("offline_access Mail.Read"));
      return jsonResponse(remoteResponse);
    }) as typeof fetch;
    const graph = provider(secrets.service, fetchImplementation);
    await authorize(graph);

    remoteResponse = { value: [], "@odata.nextLink": { unsafe: true } };
    await expect(graph.invoke("microsoft365.mail.search", {})).rejects.toThrow(/invalid response/u);
    remoteResponse = { value: [], "@odata.nextLink": "" };
    await expect(graph.invoke("microsoft365.mail.search", {})).rejects.toThrow(/invalid response/u);

    const attachment = {
      "@odata.type": "#microsoft.graph.fileAttachment",
      id: "attachment-1",
      name: "fixture.bin",
      contentType: "application/octet-stream",
      size: 1,
      isInline: false,
      lastModifiedDateTime: "2026-07-15T12:00:00Z",
    };
    remoteResponse = { ...attachment, contentBytes: "not base64" };
    const result = (await graph.invoke("microsoft365.mail.attachment.get", {
      messageId: "message-1",
      attachmentId: "attachment-1",
    })) as Record<string, unknown>;
    expect(result).not.toHaveProperty("contentBytes");
    expect(result.content).toMatchObject({ status: "unsupported", retryable: false });
    remoteResponse = { ...attachment, "@odata.type": "#microsoft.graph.futureAttachment" };
    await expect(
      graph.invoke("microsoft365.mail.attachment.get", {
        messageId: "message-1",
        attachmentId: "attachment-1",
      }),
    ).rejects.toThrow(/unsupported attachment type/u);
  });

  it("projects reference attachments without returning server URLs or unknown fields", async () => {
    const secrets = memorySecrets();
    const fetchImplementation = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/token")) return jsonResponse(tokenBody("offline_access Mail.Read"));
      return jsonResponse({
        "@odata.type": "#microsoft.graph.referenceAttachment",
        id: "attachment-1",
        name: "Cloud file",
        contentType: null,
        size: 4_096,
        isInline: false,
        lastModifiedDateTime: "2026-07-15T12:00:00Z",
        sourceUrl: "https://example.invalid/private",
        previewUrl: "https://example.invalid/preview",
        fixtureProperty: { preserved: true },
      });
    }) as typeof fetch;
    const graph = provider(secrets.service, fetchImplementation);
    await authorize(graph);

    await expect(
      graph.invoke("microsoft365.mail.attachment.get", {
        messageId: "message-1",
        attachmentId: "attachment-1",
      }),
    ).resolves.toEqual({
      mailbox: UNKNOWN_MAILBOX,
      kind: "reference",
      id: "attachment-1",
      name: "Cloud file",
      contentType: null,
      size: 4_096,
      isInline: false,
      lastModifiedDateTime: "2026-07-15T12:00:00Z",
    });
  });

  it("rejects a Graph collection larger than the requested result bound", async () => {
    const secrets = memorySecrets();
    const fetchImplementation = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/token")) return jsonResponse(tokenBody("offline_access Mail.Read"));
      return jsonResponse({ value: Array.from({ length: 26 }, (_, id) => ({ id })) });
    }) as typeof fetch;
    const graph = provider(secrets.service, fetchImplementation);
    await authorize(graph);

    await expect(graph.invoke("microsoft365.mail.search", { limit: 25 })).rejects.toThrow(
      /invalid collection/u,
    );
  });

  it("validates minimum resource identity without projecting response fields", async () => {
    const secrets = memorySecrets();
    const fetchImplementation = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/token")) {
        return jsonResponse(tokenBody("offline_access Mail.Read Mail.ReadWrite"));
      }
      return init?.method === "POST"
        ? jsonResponse({ isDraft: true }, 201)
        : jsonResponse({ value: [null] });
    }) as typeof fetch;
    const graph = provider(secrets.service, fetchImplementation);
    await authorize(graph, ["mail.read", "mail.draft.create"]);

    await expect(graph.invoke("microsoft365.mail.search", {})).rejects.toThrow(/invalid response/u);
    await expect(
      graph.invoke(
        "microsoft365.mail.draft.create",
        {
          to: ["person@example.edu"],
          subject: "Fixture",
          body: "Fixture",
        },
        invocation(),
      ),
    ).rejects.toThrow(/invalid response/u);
  });

  it("rejects overlarge Graph responses before pass-through", async () => {
    const secrets = memorySecrets();
    const fetchImplementation = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/token")) return jsonResponse(tokenBody("offline_access Mail.Read"));
      return jsonResponse({ value: [], padding: "x".repeat(1024 * 1024) });
    }) as typeof fetch;
    const graph = provider(secrets.service, fetchImplementation);
    await authorize(graph);
    await expect(graph.invoke("microsoft365.mail.search", {})).rejects.toThrow(/exceeded/u);
    await expect(graph.invoke("microsoft365.mail.get", { messageId: "message-1" })).rejects.toThrow(
      /exceeded/u,
    );
  });

  it("propagates cancellation and enforces request timeout", async () => {
    const secrets = memorySecrets();
    let requests = 0;
    const fetchImplementation = ((_input: RequestInfo | URL, init?: RequestInit) => {
      requests += 1;
      if (requests === 1) {
        return Promise.resolve(jsonResponse(tokenBody("offline_access Mail.Read")));
      }
      return new Promise<Response>((_resolve, reject) => {
        if (init?.signal?.aborted) {
          reject(new DOMException("aborted", "AbortError"));
          return;
        }
        init?.signal?.addEventListener(
          "abort",
          () => reject(new DOMException("aborted", "AbortError")),
          { once: true },
        );
      });
    }) as typeof fetch;
    const graph = provider(secrets.service, fetchImplementation, 20);
    await authorize(graph);
    const controller = new AbortController();
    const cancelled = graph.invoke("microsoft365.mail.search", {}, { signal: controller.signal });
    controller.abort();
    // Public errors reach the agent; anything else is reported as a generic tool failure.
    await expect(cancelled).rejects.toMatchObject({
      _tag: "IntegrationProviderPublicError",
      message: "Microsoft request was cancelled.",
    });
    await expect(graph.invoke("microsoft365.mail.search", {})).rejects.toMatchObject({
      _tag: "IntegrationProviderPublicError",
      message: "Microsoft request timed out.",
    });
  });

  it("lists the newest Inbox messages when mail search has no query", async () => {
    const secrets = memorySecrets();
    const calls: string[] = [];
    const fetchImplementation = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/token")) return jsonResponse(tokenBody("offline_access Mail.Read"));
      calls.push(decodeURIComponent(url));
      return jsonResponse({ value: [] });
    }) as typeof fetch;
    const graph = provider(secrets.service, fetchImplementation);
    await authorize(graph);
    await graph.invoke("microsoft365.mail.search", { limit: 3 });
    await graph.invoke("microsoft365.mail.search", { query: "  " });
    await graph.invoke("microsoft365.mail.search", { query: "budget" });
    expect(calls).toHaveLength(3);
    for (const url of calls.slice(0, 2)) {
      expect(
        url.startsWith("https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages?"),
      ).toBe(true);
      expect(url).toContain("$orderby=receivedDateTime+desc");
      expect(url).not.toContain("$search");
    }
    expect(calls[2]?.startsWith("https://graph.microsoft.com/v1.0/me/messages?")).toBe(true);
    expect(calls[2]).toContain('$search="budget"');
  });

  it("makes close idempotent and aborts in-flight work without deleting credentials", async () => {
    const secrets = memorySecrets();
    let requests = 0;
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const fetchImplementation = ((_input: RequestInfo | URL, init?: RequestInit) => {
      requests += 1;
      if (requests === 1) {
        return Promise.resolve(jsonResponse(tokenBody("offline_access Mail.Read")));
      }
      markStarted();
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener(
          "abort",
          () => reject(new DOMException("aborted", "AbortError")),
          { once: true },
        );
      });
    }) as typeof fetch;
    const graph = provider(secrets.service, fetchImplementation);
    await authorize(graph);
    const invocation = graph.invoke("microsoft365.mail.search", {});
    await started;
    const closing = graph.close();
    await expect(invocation).rejects.toThrow(/closed/u);
    await expect(closing).resolves.toBeUndefined();
    await expect(graph.close()).resolves.toBeUndefined();
    expect(secrets.values.has(MICROSOFT_GRAPH_SECRET_SUFFIX)).toBe(true);
  });

  it("does not return data or restore credentials when disconnect races an invocation", async () => {
    const secrets = memorySecrets();
    let requests = 0;
    let releaseGraph!: () => void;
    let markGraphStarted!: () => void;
    const graphStarted = new Promise<void>((resolve) => {
      markGraphStarted = resolve;
    });
    const graphGate = new Promise<void>((resolve) => {
      releaseGraph = resolve;
    });
    const fetchImplementation = (async (_input: RequestInfo | URL) => {
      requests += 1;
      if (requests === 1) return jsonResponse(tokenBody("offline_access Mail.Read"));
      markGraphStarted();
      await graphGate;
      return jsonResponse({ value: [] });
    }) as typeof fetch;
    const graph = provider(secrets.service, fetchImplementation);
    await authorize(graph);
    const invocation = graph.invoke("microsoft365.mail.search", {});
    await graphStarted;
    await graph.disconnect(lifecycle());
    releaseGraph();
    await expect(invocation).rejects.toThrow(/revoked/u);
    expect(secrets.values.has(MICROSOFT_GRAPH_SECRET_SUFFIX)).toBe(false);
    expect(await graph.status()).toMatchObject({ state: "not_connected" });
  });

  it("does not return Graph data after an admitted credential mutation becomes uncertain", async () => {
    const secrets = controlledSecrets({ failSetAfterWriteCall: 2 });
    let tokenCalls = 0;
    let releaseGraph!: () => void;
    let markGraphStarted!: () => void;
    const graphStarted = new Promise<void>((resolve) => {
      markGraphStarted = resolve;
    });
    const graphGate = new Promise<void>((resolve) => {
      releaseGraph = resolve;
    });
    const fetchImplementation = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/token")) {
        tokenCalls += 1;
        return jsonResponse(
          tokenBody(
            tokenCalls === 1
              ? "offline_access Mail.Read"
              : "offline_access Calendars.Read Mail.Read",
          ),
        );
      }
      markGraphStarted();
      await graphGate;
      return jsonResponse({ value: [] });
    }) as typeof fetch;
    const graph = provider(secrets.service, fetchImplementation);
    await authorize(graph);
    const incremental = await graph.connect(["calendar.read"], lifecycle());
    await approve(incremental);
    const invocation = graph.invoke("microsoft365.mail.search", {});
    await graphStarted;
    await expect(graph.poll(incremental.flowId, lifecycle())).rejects.toThrow(/uncertain set/u);
    releaseGraph();
    await expect(invocation).rejects.toThrow(/uncertain/u);
  });

  it("does not return old-session Graph data after a credential replacement", async () => {
    const secrets = memorySecrets();
    let tokenCalls = 0;
    let releaseGraph!: () => void;
    let markGraphStarted!: () => void;
    const graphStarted = new Promise<void>((resolve) => {
      markGraphStarted = resolve;
    });
    const graphGate = new Promise<void>((resolve) => {
      releaseGraph = resolve;
    });
    const fetchImplementation = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/token")) {
        tokenCalls += 1;
        return jsonResponse(
          tokenBody(
            tokenCalls === 1
              ? "offline_access Mail.Read"
              : "offline_access Calendars.Read Mail.Read",
            String(tokenCalls),
          ),
        );
      }
      markGraphStarted();
      await graphGate;
      return jsonResponse({ value: [] });
    }) as typeof fetch;
    const graph = provider(secrets.service, fetchImplementation);
    await authorize(graph);
    const replacement = await graph.connect(["calendar.read"], lifecycle());
    await approve(replacement);
    const invocation = graph.invoke("microsoft365.mail.search", {});
    await graphStarted;
    await expect(graph.poll(replacement.flowId, lifecycle())).resolves.toMatchObject({
      state: "connected",
    });
    releaseGraph();
    await expect(invocation).rejects.toThrow(/revoked/u);
  });
});

describe("MicrosoftGraphProvider OneDrive tools", () => {
  const webUrl = "https://contoso-my.sharepoint.com/personal/person/Documents/notes.txt";
  const downloadUrl =
    "https://contoso-my.sharepoint.com/personal/person/_layouts/15/download.aspx?UniqueId=fixture";
  const driveFile = {
    id: "item/id?fixture",
    name: "notes.txt",
    size: 5,
    file: { mimeType: "text/plain", hashes: { quickXorHash: "fixture" } },
    parentReference: { id: "parent-1", driveId: "drive-1", path: "/drive/root:" },
    webUrl,
    createdDateTime: "2026-07-01T00:00:00Z",
    lastModifiedDateTime: "2026-07-02T00:00:00Z",
    createdBy: { user: { displayName: "Person" } },
    fixtureProperty: { preserved: true },
  };
  const projectedFile = {
    id: "item/id?fixture",
    name: "notes.txt",
    kind: "file",
    size: 5,
    parentId: "parent-1",
    webUrl,
    mimeType: "text/plain",
    childCount: null,
    createdDateTime: "2026-07-01T00:00:00Z",
    lastModifiedDateTime: "2026-07-02T00:00:00Z",
  };
  const fileReceipt = {
    id: "item/id?fixture",
    name: "notes.txt",
    kind: "file",
    size: 5,
    parentId: "parent-1",
    webUrl,
  };

  function driveFetch(
    scopes: string,
    route: (url: string, init?: RequestInit) => Response | Promise<Response>,
  ) {
    const calls: Array<{ readonly url: string; readonly init?: RequestInit }> = [];
    const fetchImplementation = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/token")) return jsonResponse(tokenBody(`offline_access ${scopes}`));
      calls.push({ url, init });
      return route(url, init);
    }) as typeof fetch;
    return { calls, fetchImplementation };
  }

  it("lists, searches, and reads OneDrive metadata through fixed projections", async () => {
    const secrets = memorySecrets();
    const folder = {
      id: "folder-1",
      name: "Reports",
      folder: { childCount: 3 },
      parentReference: { id: "root-id" },
      webUrl: "https://contoso-my.sharepoint.com/personal/person/Documents/Reports",
      createdDateTime: null,
      lastModifiedDateTime: "2026-07-03T00:00:00Z",
    };
    const { calls, fetchImplementation } = driveFetch("Files.Read", (url) =>
      url.includes("/children?") || url.includes("/search(")
        ? jsonResponse({
            value: [driveFile, folder],
            "@odata.nextLink": "https://graph.microsoft.com/v1.0/ignored-page",
          })
        : jsonResponse(driveFile),
    );
    const graph = provider(secrets.service, fetchImplementation);
    await authorize(graph, ["files.read"]);

    const listing = {
      items: [
        projectedFile,
        {
          id: "folder-1",
          name: "Reports",
          kind: "folder",
          size: null,
          parentId: "root-id",
          webUrl: "https://contoso-my.sharepoint.com/personal/person/Documents/Reports",
          mimeType: null,
          childCount: 3,
          createdDateTime: null,
          lastModifiedDateTime: "2026-07-03T00:00:00Z",
        },
      ],
      hasMore: true,
    };
    await expect(graph.invoke("microsoft365.files.list", {})).resolves.toEqual(listing);
    await expect(
      graph.invoke("microsoft365.files.list", { folderId: "folder/1", limit: 10 }),
    ).resolves.toEqual(listing);
    await expect(
      graph.invoke("microsoft365.files.search", { query: " budget's plan ", limit: 5 }),
    ).resolves.toEqual(listing);
    await expect(
      graph.invoke("microsoft365.files.get", { itemId: "item/id?fixture" }),
    ).resolves.toEqual(projectedFile);

    const urls = calls.map(({ url }) => new URL(url));
    expect(urls[0]?.pathname).toBe("/v1.0/me/drive/root/children");
    expect(urls[0]?.searchParams.get("$top")).toBe("50");
    expect(urls[1]?.pathname).toBe("/v1.0/me/drive/items/folder%2F1/children");
    expect(urls[1]?.searchParams.get("$top")).toBe("10");
    expect(calls[2]?.url).toContain("/v1.0/me/drive/root/search(q='budget''s%20plan')?");
    expect(urls[2]?.searchParams.get("$top")).toBe("5");
    expect(urls[3]?.pathname).toBe("/v1.0/me/drive/items/item%2Fid%3Ffixture");
    for (const url of urls) {
      expect(url.searchParams.get("$select")).toBe(
        "id,name,size,file,folder,parentReference,webUrl,createdDateTime,lastModifiedDateTime",
      );
    }
    for (const { init } of calls) expect(init?.method).toBe("GET");
  });

  it("downloads bounded file content without the Graph token or returning the download URL", async () => {
    const secrets = memorySecrets();
    const binary = Uint8Array.from([0, 159, 146, 150]);
    const { calls, fetchImplementation } = driveFetch("Files.Read", (url) => {
      if (url.startsWith(downloadUrl)) {
        return new Response(url.endsWith("binary") ? binary : "hello", {
          headers: { "content-type": "application/octet-stream" },
        });
      }
      return url.includes("binary")
        ? jsonResponse({
            ...driveFile,
            id: "binary",
            size: 4,
            "@microsoft.graph.downloadUrl": `${downloadUrl}&binary`,
          })
        : jsonResponse({ ...driveFile, "@microsoft.graph.downloadUrl": downloadUrl });
    });
    const graph = provider(secrets.service, fetchImplementation);
    await authorize(graph, ["files.read"]);

    const text = await graph.invoke("microsoft365.files.content.get", {
      itemId: "item/id?fixture",
    });
    expect(text).toEqual({ ...projectedFile, contentEncoding: "text", content: "hello" });
    const encoded = await graph.invoke("microsoft365.files.content.get", { itemId: "binary" });
    expect(encoded).toMatchObject({
      id: "binary",
      size: 4,
      contentEncoding: "base64",
      content: Buffer.from(binary).toString("base64"),
    });
    expect(JSON.stringify([text, encoded])).not.toContain("download.aspx");

    expect(new URL(calls[0]!.url).pathname).toBe("/v1.0/me/drive/items/item%2Fid%3Ffixture");
    expect(new URL(calls[0]!.url).search).toBe("");
    expect(calls[1]?.url).toBe(downloadUrl);
    expect(calls[1]?.init?.redirect).toBe("error");
    expect(new Headers(calls[1]?.init?.headers).has("authorization")).toBe(false);
    expect(new Headers(calls[0]?.init?.headers).get("authorization")).toMatch(/^Bearer /u);
  });

  it("downloads files reported as empty instead of trusting the stale size", async () => {
    const secrets = memorySecrets();
    const { calls, fetchImplementation } = driveFetch("Files.Read", (url) =>
      url.startsWith(downloadUrl)
        ? new Response("written after metadata read")
        : jsonResponse({ ...driveFile, size: 0, "@microsoft.graph.downloadUrl": downloadUrl }),
    );
    const graph = provider(secrets.service, fetchImplementation);
    await authorize(graph, ["files.read"]);

    await expect(
      graph.invoke("microsoft365.files.content.get", { itemId: "item/id?fixture" }),
    ).resolves.toMatchObject({ contentEncoding: "text", content: "written after metadata read" });
    expect(calls.map(({ url }) => url)).toContain(downloadUrl);
  });

  it("refuses folders, oversize files, and non-SharePoint download hosts before downloading", async () => {
    const secrets = memorySecrets();
    const items: Record<string, unknown> = {
      folder: { id: "folder", name: "Reports", folder: { childCount: 0 } },
      large: {
        ...driveFile,
        id: "large",
        size: 256 * 1024 + 1,
        "@microsoft.graph.downloadUrl": downloadUrl,
      },
      "foreign-host": {
        ...driveFile,
        id: "foreign-host",
        "@microsoft.graph.downloadUrl": "https://attacker.example/download",
      },
      "http-host": {
        ...driveFile,
        id: "http-host",
        "@microsoft.graph.downloadUrl": downloadUrl.replace("https:", "http:"),
      },
      "missing-url": { ...driveFile, id: "missing-url" },
    };
    const { calls, fetchImplementation } = driveFetch("Files.Read", (url) =>
      jsonResponse(items[decodeURIComponent(new URL(url).pathname.split("/").at(-1)!)]),
    );
    const graph = provider(secrets.service, fetchImplementation);
    await authorize(graph, ["files.read"]);

    await expect(
      graph.invoke("microsoft365.files.content.get", { itemId: "folder" }),
    ).rejects.toThrow(/not a file/u);
    await expect(
      graph.invoke("microsoft365.files.content.get", { itemId: "large" }),
    ).rejects.toThrow(/256 KB/u);
    for (const itemId of ["foreign-host", "http-host", "missing-url"]) {
      await expect(graph.invoke("microsoft365.files.content.get", { itemId })).rejects.toThrow(
        /Microsoft/u,
      );
    }
    expect(calls.every(({ url }) => url.startsWith("https://graph.microsoft.com/"))).toBe(true);
  });

  it("rejects projected item URLs outside SharePoint hosts", async () => {
    const secrets = memorySecrets();
    const { fetchImplementation } = driveFetch("Files.Read", () =>
      jsonResponse({ ...driveFile, webUrl: "https://example.com/notes.txt" }),
    );
    const graph = provider(secrets.service, fetchImplementation);
    await authorize(graph, ["files.read"]);
    await expect(graph.invoke("microsoft365.files.get", { itemId: "item-1" })).rejects.toThrow(
      /invalid response/u,
    );
  });

  it("creates folders and new files, replaces content, and renames through fixed endpoints", async () => {
    const secrets = memorySecrets();
    const events: string[] = [];
    const { calls, fetchImplementation } = driveFetch("Files.ReadWrite", (_url, init) => {
      events.push("graph");
      return jsonResponse(driveFile, init?.method === "PATCH" ? 200 : 201);
    });
    const graph = provider(secrets.service, fetchImplementation);
    await authorize(graph, ["files.write"]);

    await expect(
      graph.invoke("microsoft365.files.folder.create", { name: "Reports" }, invocation(events)),
    ).resolves.toEqual(fileReceipt);
    await expect(
      graph.invoke(
        "microsoft365.files.folder.create",
        { name: "Q3", parentFolderId: "folder/1" },
        invocation(events),
      ),
    ).resolves.toEqual(fileReceipt);
    await expect(
      graph.invoke(
        "microsoft365.files.create",
        { name: "notes #1.md", content: "# Notes", contentType: "text/markdown" },
        invocation(events),
      ),
    ).resolves.toEqual(fileReceipt);
    await expect(
      graph.invoke(
        "microsoft365.files.create",
        {
          name: "image.png",
          parentFolderId: "folder/1",
          content: "AAECAw==",
          contentEncoding: "base64",
          contentType: "image/png",
          conflictBehavior: "rename",
        },
        invocation(events),
      ),
    ).resolves.toEqual(fileReceipt);
    await expect(
      graph.invoke(
        "microsoft365.files.content.update",
        { itemId: "item/id?fixture", content: "hello" },
        invocation(events),
      ),
    ).resolves.toEqual(fileReceipt);
    await expect(
      graph.invoke(
        "microsoft365.files.rename",
        { itemId: "item/id?fixture", name: "renamed.txt" },
        invocation(events),
      ),
    ).resolves.toEqual(fileReceipt);

    expect(events).toEqual(Array.from({ length: 6 }, () => ["beginCommit", "graph"]).flat());
    const request = (index: number) => ({
      url: calls[index]?.url,
      method: calls[index]?.init?.method,
      contentType: new Headers(calls[index]?.init?.headers).get("content-type"),
    });
    expect(request(0)).toEqual({
      url: "https://graph.microsoft.com/v1.0/me/drive/root/children",
      method: "POST",
      contentType: "application/json",
    });
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({
      name: "Reports",
      folder: {},
      "@microsoft.graph.conflictBehavior": "fail",
    });
    expect(request(1).url).toBe(
      "https://graph.microsoft.com/v1.0/me/drive/items/folder%2F1/children",
    );
    expect(request(2)).toEqual({
      url: "https://graph.microsoft.com/v1.0/me/drive/root:/notes%20%231.md:/content?@microsoft.graph.conflictBehavior=fail",
      method: "PUT",
      contentType: "text/markdown; charset=utf-8",
    });
    expect(new TextDecoder().decode(calls[2]?.init?.body as Uint8Array)).toBe("# Notes");
    expect(request(3)).toEqual({
      url: "https://graph.microsoft.com/v1.0/me/drive/items/folder%2F1:/image.png:/content?@microsoft.graph.conflictBehavior=rename",
      method: "PUT",
      contentType: "image/png",
    });
    expect(Array.from(calls[3]!.init!.body as Uint8Array)).toEqual([0, 1, 2, 3]);
    expect(request(4)).toEqual({
      url: "https://graph.microsoft.com/v1.0/me/drive/items/item%2Fid%3Ffixture/content",
      method: "PUT",
      contentType: "text/plain; charset=utf-8",
    });
    expect(request(5)).toEqual({
      url: "https://graph.microsoft.com/v1.0/me/drive/items/item%2Fid%3Ffixture",
      method: "PATCH",
      contentType: "application/json",
    });
    expect(JSON.parse(String(calls[5]?.init?.body))).toEqual({ name: "renamed.txt" });
  });

  it("keeps OneDrive read and write capabilities independent", async () => {
    const secrets = memorySecrets();
    const { calls, fetchImplementation } = driveFetch("Files.ReadWrite", () =>
      jsonResponse(driveFile),
    );
    const graph = provider(secrets.service, fetchImplementation);
    await authorize(graph, ["files.write"]);
    await expect(graph.invoke("microsoft365.files.list", {})).rejects.toThrow(/not granted/u);
    await expect(graph.invoke("microsoft365.files.get", { itemId: "item-1" })).rejects.toThrow(
      /not granted/u,
    );
    expect(calls).toHaveLength(0);
  });

  it("rejects unsafe OneDrive input and unapproved writes before Graph", async () => {
    const secrets = memorySecrets();
    const { calls, fetchImplementation } = driveFetch("Files.Read Files.ReadWrite", () =>
      jsonResponse(driveFile),
    );
    const graph = provider(secrets.service, fetchImplementation);
    await authorize(graph, ["files.read", "files.write"]);

    for (const name of [
      "",
      "..",
      "a/b",
      "a\\b",
      "a:b",
      'a"b',
      "a*b",
      "a?b",
      "a<b",
      "a|b",
      " leading",
      "trailing ",
      "trailing.",
      "line\nbreak",
      "x".repeat(256),
    ]) {
      await expect(
        graph.invoke("microsoft365.files.create", { name, content: "x" }, invocation()),
      ).rejects.toBeDefined();
      await expect(
        graph.invoke("microsoft365.files.rename", { itemId: "item-1", name }, invocation()),
      ).rejects.toBeDefined();
    }
    for (const input of [
      { name: "a.bin", content: "not base64!", contentEncoding: "base64" },
      { name: "a.bin", content: "AAE", contentEncoding: "base64" },
      { name: "a.txt", content: "x", contentType: "text/plain; charset=utf-8" },
      { name: "a.txt", content: "x", conflictBehavior: "replace" },
      { name: "a.txt", content: "x".repeat(4 * 1024 * 1024 + 1) },
      { name: "a.txt", content: "é".repeat(2 * 1024 * 1024 + 1) },
      { name: "a.txt", content: "x", extra: true },
    ]) {
      await expect(
        graph.invoke("microsoft365.files.create", input, invocation()),
      ).rejects.toBeDefined();
    }
    await expect(graph.invoke("microsoft365.files.search", { query: "  " })).rejects.toBeDefined();
    await expect(graph.invoke("microsoft365.files.list", { limit: 101 })).rejects.toBeDefined();
    await expect(
      graph.invoke("microsoft365.files.create", { name: "a.txt", content: "x" }),
    ).rejects.toThrow(/commit admission/u);
    await expect(
      graph.invoke(
        "microsoft365.files.content.update",
        { itemId: "item-1", content: "x" },
        { ...invocation(), writeApproved: false },
      ),
    ).rejects.toThrow(/commit admission/u);
    expect(calls).toHaveLength(0);
  });
});
