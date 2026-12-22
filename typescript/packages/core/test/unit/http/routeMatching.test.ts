import { describe, it, expect } from "vitest";
import {
  x402HTTPResourceServer,
  HTTPRequestContext,
  HTTPAdapter,
} from "../../../src/http/x402HTTPResourceServer";
import { x402ResourceServer } from "../../../src/server/x402ResourceServer";

class StubAdapter implements HTTPAdapter {
  getHeader(): string | undefined {
    return undefined;
  }
  getMethod(): string {
    return "GET";
  }
  getPath(): string {
    return "/";
  }
  getUrl(): string {
    return "http://localhost/";
  }
  getAcceptHeader(): string {
    return "";
  }
  getUserAgent(): string {
    return "";
  }
}

type DecodedPathNormalizer = {
  normalizeDecodedPath: (path: string) => string;
};

function context(path: string, method: string = "GET", decodedPath?: string): HTTPRequestContext {
  return {
    adapter: new StubAdapter(),
    path,
    method,
    decodedPath,
  };
}

describe("normalizeDecodedPath", () => {
  const server = new x402HTTPResourceServer({} as x402ResourceServer, {
    "GET /api/premium": { accepts: [] },
  });
  const normalizeDecodedPath = (path: string): string =>
    (server as unknown as DecodedPathNormalizer).normalizeDecodedPath(path);

  it.each([
    ["/api", "/api"],
    ["/api/", "/api"],
    ["/api//users", "/api/users"],
    ["/api?query=1", "/api"],
    ["/api#fragment", "/api"],
    ["", "/"],
    ["/api/premium", "/api/premium"],
  ])("normalizes %s to %s", (inputPath, expected) => {
    expect(normalizeDecodedPath(inputPath)).toBe(expected);
  });

  it("does not re-decode percent-escapes", () => {
    expect(normalizeDecodedPath("/api/x%41")).toBe("/api/x%41");
  });
});

describe("decoded path divergence bypass", () => {
  const server = (pattern: string = "GET /api/premium"): x402HTTPResourceServer =>
    new x402HTTPResourceServer({} as x402ResourceServer, {
      [pattern]: { accepts: [] },
    });

  it.each([["/api%2Fpremium"], ["/api%2fpremium"], ["/%61pi%2Fpremium"]])(
    "literal route requires payment when decoded path matches %s",
    escapedPath => {
      expect(server().requiresPayment(context(escapedPath, "GET", "/api/premium"))).toBe(true);
    },
  );

  it("literal route misses without decoded path", () => {
    expect(server().requiresPayment(context("/api%2Fpremium", "GET", undefined))).toBe(false);
  });

  it("real extra segment still not matched", () => {
    const httpServer = server("GET /api/users/:id");
    expect(httpServer.requiresPayment(context("/api/users/x/y", "GET", "/api/users/x/y"))).toBe(
      false,
    );
  });

  it("unrelated decoded path does not require payment", () => {
    expect(server().requiresPayment(context("/public/report", "GET", "/public/report"))).toBe(
      false,
    );
  });
});

describe("HEAD route matching", () => {
  it("requires payment for HEAD when the route is GET-only", () => {
    const httpServer = new x402HTTPResourceServer({} as x402ResourceServer, {
      "GET /api/premium": { accepts: [] },
    });

    expect(httpServer.requiresPayment(context("/api/premium", "HEAD"))).toBe(true);
  });

  it("prefers an explicit HEAD route over the GET fallback", () => {
    const getConfig = { accepts: [], description: "GET route" };
    const headConfig = { accepts: [], description: "HEAD route" };
    const httpServer = new x402HTTPResourceServer({} as x402ResourceServer, {
      "GET /api/premium": getConfig,
      "HEAD /api/premium": headConfig,
    });
    const getRouteConfig = (
      httpServer as unknown as {
        getRouteConfig: (
          path: string,
          method: string,
        ) => { config: typeof getConfig; pattern: string } | undefined;
      }
    ).getRouteConfig.bind(httpServer);

    expect(getRouteConfig("/api/premium", "HEAD")?.config).toBe(headConfig);
  });

  it("prefers an explicit HEAD wildcard over the GET exact-literal fallback", () => {
    const getConfig = { accepts: [], description: "GET route" };
    const headConfig = { accepts: [], description: "HEAD wildcard route" };
    const httpServer = new x402HTTPResourceServer({} as x402ResourceServer, {
      "GET /api/premium": getConfig,
      "HEAD /api/*": headConfig,
    });
    const getRouteConfig = (
      httpServer as unknown as {
        getRouteConfig: (
          path: string,
          method: string,
        ) => { config: typeof getConfig; pattern: string } | undefined;
      }
    ).getRouteConfig.bind(httpServer);

    expect(getRouteConfig("/api/premium", "HEAD")?.config).toBe(headConfig);
  });

  it("does not treat HEAD as equivalent to non-GET methods", () => {
    const httpServer = new x402HTTPResourceServer({} as x402ResourceServer, {
      "POST /api/premium": { accepts: [] },
    });

    expect(httpServer.requiresPayment(context("/api/premium", "HEAD"))).toBe(false);
  });
});

describe("specificity and literal-collision precedence", () => {
  type RouteConfigProbe = {
    getRouteConfig: (
      path: string,
      method: string,
    ) => { config: { description?: string }; pattern: string } | undefined;
  };

  function probe(routes: Record<string, { accepts: never[]; description: string }>) {
    const httpServer = new x402HTTPResourceServer({} as x402ResourceServer, routes);
    const getRouteConfig = (httpServer as unknown as RouteConfigProbe).getRouteConfig.bind(
      httpServer,
    );
    return (path: string, method: string = "POST") => getRouteConfig(path, method)?.config;
  }

  // Literal colons in resource paths compile to [^/]+ wildcards, so a variant
  // route like "...:batch" also matches every sibling path sharing its prefix.
  // The exact registered route for the sibling must win regardless of
  // registration order, because the route table is a config object and order
  // is not a meaningful priority signal to sellers.
  it("exact sibling route beats a colon-compiled wildcard regardless of registration order", () => {
    const batch = { accepts: [] as never[], description: "batch route" };
    const nano = { accepts: [] as never[], description: "nano route" };

    for (const routes of [
      { "POST /v1/m/openai~gpt-4.1:batch": batch, "POST /v1/m/openai~gpt-4.1-nano": nano },
      { "POST /v1/m/openai~gpt-4.1-nano": nano, "POST /v1/m/openai~gpt-4.1:batch": batch },
    ]) {
      const match = probe(routes);
      expect(match("/v1/m/openai~gpt-4.1-nano")).toBe(nano);
      expect(match("/v1/m/openai~gpt-4.1:batch")).toBe(batch);
    }
  });

  it("disambiguates sibling variant suffixes (:tee vs :batch) in both directions", () => {
    const tee = { accepts: [] as never[], description: "tee route" };
    const batch = { accepts: [] as never[], description: "batch route" };
    const match = probe({
      "POST /v1/m/deepseek~deepseek-v4.1-flash-1214:tee": tee,
      "POST /v1/m/deepseek~deepseek-v4.1-flash-1214:batch": batch,
    });

    expect(match("/v1/m/deepseek~deepseek-v4.1-flash-1214:tee")).toBe(tee);
    expect(match("/v1/m/deepseek~deepseek-v4.1-flash-1214:batch")).toBe(batch);
  });

  it("specific exact route beats an explicit catch-all wildcard, catch-all still catches the rest", () => {
    const users = { accepts: [] as never[], description: "users route" };
    const catchAll = { accepts: [] as never[], description: "catch-all route" };

    for (const routes of [
      { "GET /api/*": catchAll, "GET /api/users": users },
      { "GET /api/users": users, "GET /api/*": catchAll },
    ]) {
      const match = probe(routes);
      expect(match("/api/users", "GET")).toBe(users);
      expect(match("/api/other", "GET")).toBe(catchAll);
    }
  });

  it("intentional :param routes still match dynamic segment values", () => {
    const byId = { accepts: [] as never[], description: "user by id" };
    const match = probe({ "GET /api/users/:id": byId });

    expect(match("/api/users/123", "GET")).toBe(byId);
    expect(match("/api/users/abc", "GET")).toBe(byId);
    expect(match("/api/users", "GET")).toBeUndefined();
  });

  it("explicit param route beats a same-position glob for dynamic paths, order-independent", () => {
    const byId = { accepts: [] as never[], description: "user by id" };
    const glob = { accepts: [] as never[], description: "users glob" };

    // Both regexes match "/api/users/123": the glob is the less specific answer.
    for (const routes of [
      { "GET /api/users/:id": byId, "GET /api/users/*": glob },
      { "GET /api/users/*": glob, "GET /api/users/:id": byId },
    ]) {
      const match = probe(routes);
      expect(match("/api/users/123", "GET")).toBe(byId);
      expect(match("/api/users/123/extra", "GET")).toBe(glob);
    }
  });

  it("param-prefixed route beats a bare catch-all for deep paths, order-independent", () => {
    // Regression: scalar wildcard counting cannot express that a bare `*`
    // spans arbitrary depth while `:tenant` is a single bounded segment.
    // GET /* counted fewer wildcards and shadowed the tenant route entirely.
    const tenant = { accepts: [] as never[], description: "tenant admin route" };
    const catchAll = { accepts: [] as never[], description: "root catch-all" };

    for (const routes of [
      { "GET /:tenant/admin/*": tenant, "GET /*": catchAll },
      { "GET /*": catchAll, "GET /:tenant/admin/*": tenant },
    ]) {
      const match = probe(routes);
      expect(match("/acme/admin/report", "GET")).toBe(tenant);
      expect(match("/acme/other", "GET")).toBe(catchAll);
      expect(match("/", "GET")).toBe(catchAll);
    }
  });

  it("single-segment param beats a multi-segment glob at the same position, counts equal", () => {
    // Both patterns carry one wildcard of identical literal length, so the
    // old (wildcardCount, literalLength) keys tie and registration order used
    // to decide — but `:a` matches exactly one segment while `*` spans many.
    const param = { accepts: [] as never[], description: "param route" };
    const glob = { accepts: [] as never[], description: "glob route" };

    for (const routes of [
      { "GET /:a/b": param, "GET /*/b": glob },
      { "GET /*/b": glob, "GET /:a/b": param },
    ]) {
      const match = probe(routes);
      expect(match("/z/b", "GET")).toBe(param);
    }
  });

  it("exact route beats its own trailing-wildcard extension", () => {
    const exact = { accepts: [] as never[], description: "exact route" };
    const wild = { accepts: [] as never[], description: "wildcard route" };

    for (const routes of [
      { "GET /a/b": exact, "GET /a/b/*": wild },
      { "GET /a/b/*": wild, "GET /a/b": exact },
    ]) {
      const match = probe(routes);
      expect(match("/a/b", "GET")).toBe(exact);
      expect(match("/a/b/c", "GET")).toBe(wild);
    }
  });

  it("a route that continues after a mid-path wildcard beats the shorter catch-all", () => {
    const raw = { accepts: [] as never[], description: "raw file" };
    const files = { accepts: [] as never[], description: "file listing" };

    for (const routes of [
      { "GET /files/*/raw": raw, "GET /files/*": files },
      { "GET /files/*": files, "GET /files/*/raw": raw },
    ]) {
      const match = probe(routes);
      expect(match("/files/a/b/raw", "GET")).toBe(raw);
      expect(match("/files/a/b", "GET")).toBe(files);
    }
  });

  it("does not match paths nobody registered", () => {
    const match = probe({
      "POST /v1/m/openai~gpt-4.1:batch": { accepts: [] as never[], description: "batch" },
    });
    expect(match("/v1/m/openai~gpt-4.2-nano")).toBeUndefined();
  });
});
